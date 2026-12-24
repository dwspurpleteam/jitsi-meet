import type { IJitsiConference } from '../base/conference/reducer';

export const NS = 'urn:jitsi:meeting-plugins:1';

const filteredLogs = new WeakSet<Array<[number, string, string]>>();

export function redactLaunchIqLogs(log: Array<[number, string, string]>): void {
    if (filteredLogs.has(log)) {
        return;
    }
    const append = log.push.bind(log);

    // The pinned Strophe logger appends raw XMPP input before dispatching IQ handlers.
    log.push = (...entries) => append(...entries.map(([ time, direction, stanza ]): [number, string, string] => [
        time,
        direction,
        direction === 'incoming' && stanza.includes(NS) && stanza.includes('accessToken')
            ? '[Plugin launch IQ response redacted]' : stanza
    ]));
    filteredLogs.add(log);
}

export interface IActivation {
    activationId: string;
    failureCode?: string;
    pluginId: string;
    pluginVersion: string;
    state: string;
    ui?: { secureLaunch?: boolean; title: string; url: string; };
}

export interface IActivationList {
    activations: IActivation[];
    canActivate: boolean;
}

export interface ICatalogEntry {
    description?: string;
    id: string;
    name: string;
}

export interface IPluginQuery {
    activationId?: string;
    op: 'activations' | 'activate' | 'catalog' | 'context' | 'deactivate' | 'manifest' | 'versions';
    page?: number;
    pluginId?: string;
    version?: string;
}

export async function query<T>(conference: IJitsiConference, input: IPluginQuery, timeout = 25000): Promise<T> {
    const connection = conference.room.connection;

    if (input.op === 'context' && input.activationId && connection?.logger) {
        redactLaunchIqLogs(connection.logger.log);
    }
    const iq = document.createElementNS('jabber:client', 'iq');

    // Strophe serializes attributes explicitly and does not infer namespace declarations.
    iq.setAttribute('xmlns', 'jabber:client');
    iq.setAttribute('to', conference.room.roomjid);
    iq.setAttribute('type', input.op === 'activate' || input.op === 'deactivate' ? 'set' : 'get');
    const payload = document.createElementNS(NS, 'query');

    payload.setAttribute('xmlns', NS);
    payload.textContent = JSON.stringify(input);
    iq.append(payload);
    const result = await connection?.sendIQ2(iq, { timeout });

    if (result?.getAttribute('from') !== conference.room.roomjid) {
        throw new Error('Unexpected plugin response sender');
    }

    const content = result.getElementsByTagNameNS(NS, 'query')[0]?.textContent;

    if (!content) {
        throw new Error('Empty plugin response');
    }

    return JSON.parse(content) as T;
}

export async function pages<T>(conference: IJitsiConference, input: IPluginQuery): Promise<T[]> {
    const entries: T[] = [];
    let page = 1;

    while (true) {
        const response = await query<{ items: T[]; totalPages: number; }>(conference, { ...input, page });

        if (!Array.isArray(response.items) || !Number.isInteger(response.totalPages)) {
            throw new Error('Invalid registry page');
        }
        entries.push(...response.items);

        if (page >= response.totalPages) {
            return entries;
        }
        page++;
    }
}

export function iframeUrl(value: string, callId: string, activationId?: string): string | undefined {
    try {
        const url = new URL(value);

        if (url.protocol !== 'https:' || url.username || url.password) {
            return undefined;
        }
        if (activationId) {
            url.searchParams.set('activationId', activationId);
        } else {
            url.searchParams.set('callId', callId);
        }

        return url.href;
    } catch {
        return undefined;
    }
}
