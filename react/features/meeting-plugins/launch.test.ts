// @vitest-environment jsdom

import { GetLaunchContextMessage } from '@dwspurpleteam/plugin-frontend-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { NS, redactLaunchIqLogs } from './api';
import { launchResult, loadPluginDocument, matchesLaunchFrame } from './launch';

const activationId = 'c255d2ff-81df-48b2-b375-0a0d569b29b6';
const url = `https://meet.example.org/apps/plugin-quiz/?activationId=${activationId}`;
const nonce = 'a'.repeat(43);
const basicRequest: GetLaunchContextMessage = {
    type: 'PluginGetLaunchParams', schemaVersion: 2, nonce, requestId: 'b'.repeat(43)
};
const secureRequest = { ...basicRequest, activationId, documentNonce: nonce };
const basic = {
    call: { id: 'call', name: 'Room' },
    session: { id: 'endpoint' },
    user: { displayName: 'Participant', id: 'user', isGuest: false }
};
const secure = {
    ...basic,
    schemaVersion: 2,
    activationId,
    pluginId: 'quiz',
    roomId: 'room',
    runtimeCallId: 'call',
    subjectId: 'user',
    identity: { kind: 'account', identified: true },
    platformRole: 'speaker',
    platformPermissions: { meetingJoin: true },
    apiBaseUrl: 'https://meet.example.org/apps/plugin-quiz/api/v1',
    accessToken: 'c'.repeat(43),
    expiresAt: new Date(Date.now() + 300000).toISOString()
};

describe('plugin launch', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('requires the current activation and the proof from its document', () => {
        expect(matchesLaunchFrame(secureRequest, activationId, true, nonce)).toBe(true);
        expect(matchesLaunchFrame(secureRequest, 'other-activation', true, nonce)).toBe(false);
        expect(matchesLaunchFrame(secureRequest, activationId, true, 'd'.repeat(43))).toBe(false);
        expect(matchesLaunchFrame(secureRequest, activationId, true)).toBe(false);
        expect(matchesLaunchFrame(secureRequest, activationId, false, nonce)).toBe(false);
        expect(matchesLaunchFrame(basicRequest, activationId, false)).toBe(true);
    });

    it('redacts grants before Strophe stores the IQ in downloadable logs', () => {
        const log: Array<[number, string, string]> = [];
        const stanza = (data: object) => `<iq><query xmlns="${NS}">${JSON.stringify(data)}</query></iq>`;

        redactLaunchIqLogs(log);
        redactLaunchIqLogs(log);
        log.push([ 1000, 'incoming', stanza(basic) ], [ 1001, 'incoming', stanza(secure) ]);
        expect(log[0]).toEqual([ 1000, 'incoming', stanza(basic) ]);
        expect(log[1][2]).not.toContain(secure.accessToken);
    });

    it('returns only basic context for Attendance and validates the Quiz binding', () => {
        expect(launchResult(basicRequest, basic, 'call', 'endpoint', 'attendance').data).toEqual(basic);
        expect(() => launchResult(basicRequest, secure, 'call', 'endpoint', 'attendance')).toThrow();
        expect(launchResult(secureRequest, secure, 'call', 'endpoint', 'quiz').data).toEqual(secure);
        expect(() => launchResult(secureRequest, secure, 'other-call', 'endpoint', 'quiz')).toThrow();
        expect(() => launchResult(secureRequest, secure, 'call', 'other-endpoint', 'quiz')).toThrow();
        expect(() => launchResult(secureRequest, secure, 'call', 'endpoint', 'attendance')).toThrow();
    });

    it('installs unique document proof and resolves relative assets against the registered URL', async () => {
        const fetch = vi.fn(() => {
            const response = new Response('<base href="https://other.example/">'
                + '<meta name="plugin-document-nonce" content="untrusted"><div id="root"></div>', {
                headers: { 'content-type': 'text/html; charset=utf-8' }
            });

            Object.defineProperty(response, 'url', { value: url });

            return Promise.resolve(response);
        });

        vi.stubGlobal('fetch', fetch);
        const signal = new AbortController().signal;
        const entry = await loadPluginDocument(url, signal);
        const document = new DOMParser().parseFromString(entry.srcDoc, 'text/html');

        expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ credentials: 'omit', redirect: 'error', signal }));
        expect(document.querySelectorAll('base')).toHaveLength(1);
        expect(document.querySelector('base')?.href).toBe(url);
        expect(document.querySelectorAll('meta[name=plugin-document-nonce]')).toHaveLength(1);
        expect(document.querySelector('meta[name=plugin-document-nonce]')?.getAttribute('content')).toBe(entry.nonce);
        expect((await loadPluginDocument(url, signal)).nonce).not.toBe(entry.nonce);
    });
});
