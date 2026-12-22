import {
    GetLaunchContextMessage,
    LaunchContextResultMessage,
    parseLaunchContextResponseMessage
} from '@dwspurpleteam/plugin-frontend-sdk';

export { parseGetLaunchContextMessage } from '@dwspurpleteam/plugin-frontend-sdk';

const MAX_DOCUMENT_BYTES = 1024 * 1024;

export interface IPluginDocument {
    nonce: string;
    srcDoc: string;
    url: string;
}

export async function loadPluginDocument(url: string, signal: AbortSignal): Promise<IPluginDocument> {
    const response = await fetch(url, {
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal
    });
    const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();

    if (!response.ok || response.url !== url || mime !== 'text/html' || !response.body) {
        throw new Error('Plugin document unavailable');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let html = '';
    let size = 0;

    try {
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
            size += chunk.value.byteLength;
            if (size > MAX_DOCUMENT_BYTES) {
                await reader.cancel();
                throw new Error('Plugin document exceeds the size limit');
            }
            html += decoder.decode(chunk.value, { stream: true });
        }
        html += decoder.decode();
    } finally {
        reader.releaseLock();
    }

    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const nonce = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const entry = new DOMParser().parseFromString(html, 'text/html');
    const base = entry.createElement('base');
    const proof = entry.createElement('meta');

    entry.querySelectorAll('base, meta[name="plugin-document-nonce" i]').forEach(node => node.remove());
    base.href = url;
    proof.name = 'plugin-document-nonce';
    proof.content = nonce;
    entry.head.prepend(base, proof);

    return { nonce, srcDoc: `<!doctype html>${entry.documentElement.outerHTML}`, url };
}

export function matchesLaunchFrame(
        request: GetLaunchContextMessage,
        activationId: string,
        secureLaunch: boolean,
        nonce?: string): boolean {
    return secureLaunch
        ? Boolean(nonce && request.activationId === activationId && request.documentNonce === nonce)
        : request.activationId === undefined;
}

export function launchResult(
        request: GetLaunchContextMessage,
        context: unknown,
        callId: string,
        sessionId: string,
        pluginId: string): LaunchContextResultMessage {
    const response = parseLaunchContextResponseMessage({
        type: 'PluginGetLaunchParamsResult',
        schemaVersion: 2,
        requestId: request.requestId,
        nonce: request.nonce,
        data: context
    }, request);

    if (response.type !== 'PluginGetLaunchParamsResult' || response.data.call.id !== callId
            || response.data.session.id !== sessionId || ('accessToken' in response.data
                && (response.data.pluginId !== pluginId || Date.parse(response.data.expiresAt) <= Date.now()))) {
        throw new Error('Unexpected plugin launch context');
    }

    return response;
}
