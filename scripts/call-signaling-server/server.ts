/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Zero-config WebRTC signaling server for in-editor video calls.
 *
 * Relays SDP offers/answers and ICE candidates between the members of an
 * ephemeral room and owns room membership. Media never touches this server:
 * peers connect directly over WebRTC (DTLS-SRTP). All state is in memory —
 * a restart drops every room by design. See README.md for the wire protocol.
 *
 * Run with `pnpm run call-signaling-server` (node 24, type-stripped, no build),
 * following the `scripts/mock-policy-server/` precedent. Not shipped with
 * VS Code.
 */

import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';

import { CallRoomRegistry, type IRegistryHost } from '../../src/vs/workbench/contrib/videoCall/common/callRoomRegistry.ts';
import type { CallSignalingErrorCode, IClientSignalingMessage, IServerSignalingMessage } from '../../src/vs/workbench/contrib/videoCall/common/callSignalingProtocol.ts';

const DEFAULT_PORT = 8765;

interface ServerArgs {
	host?: string;
	port?: number;
	help: boolean;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
	printHelp();
	process.exit(0);
}
const PORT = args.port ?? DEFAULT_PORT;
const HOST = args.host || '127.0.0.1';

// Generated at startup and printed once; clients pass it as the `tkn` query
// parameter, mirroring the agentHost connection-token pattern
// (src/vs/platform/agentHost/node/webSocketTransport.ts). This gates the
// endpoint against drive-by connections on shared dev machines.
const CONNECTION_TOKEN = randomBytes(24).toString('hex');
const connectionTokenHash = createHash('sha256').update(CONNECTION_TOKEN).digest();

/** Constant-time token check: never leaks the value through timing. */
function isValidToken(candidate: string | undefined): boolean {
	if (!candidate) {
		return false;
	}
	const candidateHash = createHash('sha256').update(candidate).digest();
	return candidateHash.equals(connectionTokenHash);
}

// ---- Registry wiring --------------------------------------------------------

let idCounter = 0;
const registryHost: IRegistryHost = {
	// Time + counter + entropy: unique across processes that share a machine
	// clock, unique across restarts of this process, unguessable enough to
	// serve as a participant identity for the life of a room.
	nextId: () => `${Date.now().toString(36)}-${(idCounter++).toString(36)}-${randomBytes(8).toString('hex')}`
};
const registry = new CallRoomRegistry(registryHost);

/** The open socket for each participant id. Present exactly while connected. */
const socketByParticipantId = new Map<string, WebSocket>();
/** The participant id each socket currently speaks as, if any. */
const participantIdBySocket = new Map<WebSocket, string>();

function send(participantId: string, message: IServerSignalingMessage): void {
	const socket = socketByParticipantId.get(participantId);
	if (socket && socket.readyState === WebSocket.OPEN) {
		socket.send(JSON.stringify(message));
	}
}

function sendError(socket: WebSocket, code: CallSignalingErrorCode, message: string): void {
	socket.send(JSON.stringify({ kind: 'error', code, message } satisfies IServerSignalingMessage));
}

/** Sends to every room member except `exceptId` (when given). */
function broadcast(participants: Iterable<{ readonly participantId: string }>, exceptId: string | undefined, message: IServerSignalingMessage): void {
	for (const { participantId } of participants) {
		if (participantId !== exceptId) {
			send(participantId, message);
		}
	}
}

// ---- Message handling -------------------------------------------------------

const NAME_LIMIT = 64;

function asString(value: unknown): string | undefined {
	return typeof value === 'string' ? value : undefined;
}

function trimName(value: unknown): string | undefined {
	const raw = asString(value);
	if (raw === undefined) {
		return undefined;
	}
	const trimmed = raw.trim().slice(0, NAME_LIMIT);
	return trimmed.length > 0 ? trimmed : undefined;
}

/** One inbound frame from a socket that has an identity. */
function handleJoinedMessage(participantId: string, socket: WebSocket, message: Record<string, unknown> & Partial<IClientSignalingMessage>): void {
	switch (message.kind) {
		case 'createRoom':
		case 'joinRoom':
			sendError(socket, 'alreadyInRoom', 'Leave the current room before creating or joining another.');
			return;
		case 'leave': {
			const outcome = registry.leave(participantId);
			if (outcome.outcome === 'notFound') {
				sendError(socket, 'notInRoom', 'You are not in a room.');
				return;
			}
			// Disconnect the identity before notifying, so a room-closed close
			// frame does not re-enter this path from the 'close' handler.
			detach(participantId, socket);
			notifyLeaveOutcome(outcome);
			return;
		}
		case 'offer':
		case 'answer': {
			const to = asString(message.to);
			const sdp = asString(message.sdp);
			if (!to || !sdp) {
				sendError(socket, 'invalidMessage', `"${message.kind}" requires string "to" and "sdp".`);
				return;
			}
			relay(participantId, socket, message.kind, to, { kind: message.kind, from: participantId, sdp });
			return;
		}
		case 'ice': {
			const to = asString(message.to);
			if (!to || message.candidate === undefined) {
				sendError(socket, 'invalidMessage', '"ice" requires string "to" and a "candidate".');
				return;
			}
			relay(participantId, socket, 'ice', to, { kind: 'ice', from: participantId, candidate: message.candidate });
			return;
		}
		default:
			sendError(socket, 'invalidMessage', `Unknown message kind "${asString(message.kind) ?? String(message.kind)}".`);
	}
}

/** Relays offer/answer/ICE only when both ends are members of the same room. */
function relay(participantId: string, socket: WebSocket, label: 'offer' | 'answer' | 'ice', to: string, relayMessage: IServerSignalingMessage): void {
	const room = registry.getRoomOf(participantId);
	if (!room) {
		sendError(socket, 'notInRoom', `Cannot relay "${label}" before joining a room.`);
		return;
	}
	if (to === participantId || !room.participants.has(to)) {
		sendError(socket, 'unknownParticipant', `"${to}" is not another member of your room.`);
		return;
	}
	send(to, relayMessage);
}

/** One inbound frame from a socket that has not joined a room yet. */
function handlePreJoinMessage(socket: WebSocket, message: Record<string, unknown> & Partial<IClientSignalingMessage>): void {
	switch (message.kind) {
		case 'createRoom': {
			const result = registry.createRoom(trimName(message.name));
			bind(socket, result);
			if (result.ok) {
				send(result.participant.participantId, {
					kind: 'roomCreated',
					joinCode: result.room.joinCode,
					you: toInfo(result.participant)
				});
			}
			return;
		}
		case 'joinRoom': {
			const result = registry.joinRoom(asString(message.joinCode) ?? '', trimName(message.name));
			bind(socket, result);
			if (result.ok) {
				send(result.participant.participantId, {
					kind: 'roomJoined',
					you: toInfo(result.participant),
					participants: [...result.room.participants.values()].map(toInfo)
				});
				broadcast(result.room.participants.values(), result.participant.participantId, {
					kind: 'participantJoined',
					participant: toInfo(result.participant)
				});
			}
			return;
		}
		case 'leave':
			sendError(socket, 'notInRoom', 'You are not in a room.');
			return;
		default:
			sendError(socket, 'notInRoom', 'Create or join a room first.');
	}
}

/** Binds a successful registry result to the socket; reports typed errors on it otherwise. */
function bind(socket: WebSocket, result: { ok: true; participant: { participantId: string } } | { ok: false; code: CallSignalingErrorCode; message: string }): void {
	if (!result.ok) {
		sendError(socket, result.code, result.message);
		return;
	}
	const participantId = result.participant.participantId;
	socketByParticipantId.set(participantId, socket);
	participantIdBySocket.set(socket, participantId);
}

function detach(participantId: string, socket: WebSocket): void {
	socketByParticipantId.delete(participantId);
	participantIdBySocket.delete(socket);
}

function notifyLeaveOutcome(outcome: ReturnType<CallRoomRegistry['leave']>): void {
	if (outcome.outcome === 'left') {
		broadcast(outcome.room.participants.values(), undefined, { kind: 'participantLeft', participantId: outcome.participantId });
		return;
	}
	if (outcome.outcome === 'closed') {
		for (const remaining of outcome.closedParticipants) {
			send(remaining.participantId, { kind: 'roomClosed', reason: 'hostLeft' });
			// The room is gone; the client reconnects and starts or joins anew.
			const socket = socketByParticipantId.get(remaining.participantId);
			if (socket) {
				detach(remaining.participantId, socket);
				socket.close(1000, 'room-closed');
			}
		}
	}
}

function toInfo(participant: { participantId: string; name: string | undefined; isHost: boolean }) {
	const info: { participantId: string; name?: string; isHost: boolean } = {
		participantId: participant.participantId,
		isHost: participant.isHost
	};
	if (participant.name !== undefined) {
		info.name = participant.name;
	}
	return info;
}

// ---- HTTP + WebSocket server ------------------------------------------------

const server = http.createServer((_request, response) => {
	// Plain HTTP has no role here; only the WebSocket upgrade is meaningful.
	response.writeHead(426, { 'Content-Type': 'text/plain' });
	response.end('Upgrade Required');
});

const wss = new WebSocketServer({
	server,
	// Reject the upgrade before any WebSocket framing: 403 on a missing or
	// invalid `tkn` query parameter, as the agentHost transport does.
	verifyClient: (info, callback) => {
		let token: string | undefined;
		try {
			token = new URL(info.req.url ?? '/', 'http://localhost').searchParams.get('tkn') ?? undefined;
		} catch {
			token = undefined;
		}
		if (!isValidToken(token)) {
			callback(false, 403, 'Forbidden');
			return;
		}
		callback(true);
	}
});

wss.on('connection', (socket) => {
	socket.on('message', (data) => {
		let payload: unknown;
		try {
			payload = JSON.parse(data.toString());
		} catch {
			sendError(socket, 'invalidMessage', 'Messages must be a single JSON object.');
			return;
		}
		if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
			sendError(socket, 'invalidMessage', 'Messages must be a JSON object.');
			return;
		}
		const message = payload as Record<string, unknown> & Partial<IClientSignalingMessage>;
		const participantId = participantIdBySocket.get(socket);
		if (participantId !== undefined) {
			handleJoinedMessage(participantId, socket, message);
		} else {
			handlePreJoinMessage(socket, message);
		}
	});

	socket.on('close', () => {
		const participantId = participantIdBySocket.get(socket);
		if (participantId === undefined) {
			return;
		}
		detach(participantId, socket);
		// A dropped connection leaves the room the same way `leave` does. If the
		// room already closed around this socket, this is a no-op.
		const outcome = registry.leave(participantId);
		if (outcome.outcome !== 'notFound') {
			notifyLeaveOutcome(outcome);
		}
	});

	socket.on('error', () => {
		// The 'close' handler performs the registry cleanup; nothing else to do.
	});
});

// ws re-emits the HTTP server's errors on the WebSocketServer too; an unhandled
// re-emission would crash the process before the handler below runs.
wss.on('error', () => { });

server.on('error', (error) => {
	if (Reflect.get(error, 'code') === 'EADDRINUSE') {
		console.error(`\n  Error: server already running at ws://${HOST}:${PORT}/\n`);
		process.exitCode = 1;
		return;
	}
	throw error;
});

server.listen(PORT, HOST, () => {
	console.log('');
	console.log('  Video call signaling server');
	console.log('  ---------------------------');
	console.log('');
	console.log(`  Listening  ws://${HOST}:${PORT}`);
	console.log(`  Token      ${CONNECTION_TOKEN}   (connect with ?tkn=<token>)`);
	console.log('');
	console.log('  Rooms are ephemeral: restarting this server drops them all.');
	console.log('  Media never touches this server; it relays signaling only.');
	console.log('');
});

function parseArgs(argv: string[]): ServerArgs {
	const out: ServerArgs = { help: false };
	for (let i = 0; i < argv.length; i++) {
		const argument = argv[i];
		if (argument === undefined) {
			break;
		}
		if (argument === '--help') {
			out.help = true;
			continue;
		}
		if (!argument.startsWith('--')) {
			failArgument(`Unexpected argument "${argument}".`);
		}
		const [key, inline] = argument.slice(2).split('=', 2);
		if (key === undefined || (key !== 'host' && key !== 'port')) {
			failArgument(`Unknown option "--${key ?? ''}".`);
		}
		const next = argv[i + 1];
		const value = inline ?? (next && !next.startsWith('--') ? next : undefined);
		if (!value) {
			failArgument(`Option "--${key}" requires a value.`);
		}
		if (key === 'port') {
			const port = Number(value);
			if (!Number.isInteger(port) || port < 1 || port > 65535) {
				failArgument('--port requires an integer from 1 to 65535.');
			}
			out.port = port;
		} else {
			out.host = value;
		}
		if (inline === undefined) {
			i++;
		}
	}
	return out;
}

function failArgument(message: string): never {
	console.error(`\n  Error: ${message} Run with --help for usage.\n`);
	process.exit(1);
}

function printHelp(): void {
	console.log('');
	console.log('  Zero-config WebRTC signaling server for in-editor video calls.');
	console.log('');
	console.log('  Usage:');
	console.log('    pnpm run call-signaling-server [<options>]');
	console.log('');
	console.log('  Options:');
	console.log('    --host <addr>    Address to bind (default 127.0.0.1)');
	console.log(`    --port <number>  Port to bind (default ${DEFAULT_PORT})`);
	console.log('    --help           Show this message');
	console.log('');
}
