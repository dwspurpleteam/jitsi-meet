/* eslint-disable react/no-multi-comp, react/jsx-no-bind */
import type { LaunchParams } from '@dwspurpleteam/plugin-frontend-sdk';
import React, { ReactNode, createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useSelector, useStore } from 'react-redux';

import { IReduxState } from '../app/types';
import { IJitsiConference } from '../base/conference/reducer';
import { JitsiConferenceEvents } from '../base/lib-jitsi-meet';

import { IActivation, IActivationList, IPluginQuery, query } from './api';

interface IPluginFrame {
    documentNonce?: string;
    element: HTMLIFrameElement;
    pluginId: string;
    secureLaunch: boolean;
}

interface IFrameBinding extends IPluginFrame {
    ready: boolean;
    requests: Map<MessagePort, number>;
}

function closeRequests(binding: IFrameBinding) {
    for (const [ port, timer ] of binding.requests) {
        window.clearTimeout(timer);
        port.close();
    }
    binding.requests.clear();
}

interface IHost {
    activations: IActivation[];
    callId: string;
    canActivate: boolean;
    catalogOpen: boolean;
    conference: IJitsiConference;
    frameReady: (activationId: string) => void;
    refresh: (operation?: IPluginQuery) => Promise<void>;
    registerFrame: (activationId: string, frame: IPluginFrame | null) => void;
    setCatalogOpen: (open: boolean) => void;
    syncFailed: boolean;
}

const PluginContext = createContext<IHost | undefined>(undefined);

export function usePluginHost() {
    return useContext(PluginContext);
}

function MeetingHost({ callId, children, conference }: {
    callId: string; children: ReactNode; conference?: IJitsiConference;
}) {
    const [ snapshot, setSnapshot ] = useState<IActivationList & { callId?: string; conference?: IJitsiConference; }>({
        activations: [], canActivate: false
    });
    const [ catalogOpen, setCatalogOpen ] = useState(false);
    const [ syncFailed, setSyncFailed ] = useState(false);
    const store = useStore<IReduxState>();
    const frames = useRef(new Map<string, IFrameBinding>());
    const pending = useRef<Array<{ activationId: string; data: Record<string, unknown>; expiresAt: number; }>>([]);
    const requestVersion = useRef(0);

    const refresh = useCallback(async (operation?: IPluginQuery) => {
        if (!conference || !callId) {
            return;
        }
        if (operation) {
            await query(conference, operation);
        }
        const version = ++requestVersion.current;

        try {
            const result = await query<IActivationList>(conference, { op: 'activations' });

            if (version === requestVersion.current) {
                setSnapshot({
                    ...result, callId, conference, activations: Array.isArray(result.activations) ? result.activations : []
                });
                setSyncFailed(false);
            }
        } catch {
            if (version === requestVersion.current) {
                setSyncFailed(true);
            }
        }
    }, [ callId, conference ]);

    const registerFrame = useCallback((activationId: string, frame: IPluginFrame | null) => {
        const previous = frames.current.get(activationId);

        if (previous) {
            closeRequests(previous);
        }
        if (frame) {
            frames.current.set(activationId, { ...frame, ready: false, requests: new Map() });
        } else {
            frames.current.delete(activationId);
        }
    }, []);

    const frameReady = useCallback((activationId: string) => {
        const binding = frames.current.get(activationId);

        if (!binding) {
            return;
        }
        if (binding.ready) {
            closeRequests(binding);
        }
        binding.ready = true;

        pending.current = pending.current.filter(event => {
            if (event.expiresAt < Date.now()) {
                return false;
            }
            if (event.activationId === activationId) {
                binding.element.contentWindow?.postMessage(event.data, '*');

                return false;
            }

            return true;
        });
    }, []);

    useEffect(() => {
        setSnapshot({ activations: [], canActivate: false });
        setCatalogOpen(false);
        setSyncFailed(false);
        pending.current = [];
        if (!conference || !callId) {
            return;
        }
        let current = true;
        const receive = async (event: MessageEvent) => {
            if (event.origin !== 'null' || event.data?.type !== 'PluginGetLaunchParams') {
                return;
            }
            const entry = Array.from(frames.current.entries()).find(([ , binding ]) =>
                binding.element.contentWindow === event.source);

            if (!entry || !event.source) {
                return;
            }
            const [ activationId, binding ] = entry;
            const sessionId = String(conference.myUserId() ?? '');
            const connection = conference.room.connection;
            const isCurrent = () => current && sessionId && frames.current.get(activationId) === binding
                && store.getState()['features/base/conference'].conference === conference
                && connection === conference.room.connection && sessionId === conference.myUserId()
                && callId === conference.getMeetingUniqueId() && binding.element.contentWindow === event.source;

            if (event.ports.length === 0 && !binding.secureLaunch && event.data.schemaVersion === undefined) {
                // Legacy Attendance releases have no MessageChannel support and receive only display context.
                const { requestId } = event.data;

                if (typeof requestId !== 'string' || !requestId || requestId.length > 128 || !isCurrent()) {
                    return;
                }
                try {
                    const { call, session, user } = await query<LaunchParams>(conference, { op: 'context' }, 4000);

                    if (isCurrent() && session.id === sessionId && call.id === callId) {
                        binding.element.contentWindow?.postMessage({
                            type: 'PluginGetLaunchParamsResult', requestId, data: { call, session, user }
                        }, '*');
                    }
                } catch {
                    if (isCurrent()) {
                        binding.element.contentWindow?.postMessage({
                            type: 'PluginGetLaunchParamsError', requestId,
                            error: { code: 'LAUNCH_CONTEXT_NOT_READY', message: 'Meeting context is unavailable' }
                        }, '*');
                    }
                }

                return;
            }
            if (event.ports.length !== 1 || !isCurrent() || binding.requests.size >= 4) {
                event.ports.forEach(port => port.close());

                return;
            }
            const [ port ] = event.ports;
            const timer = window.setTimeout(() => {
                binding.requests.delete(port);
                port.close();
            }, 4500);

            binding.requests.set(port, timer);
            try {
                const launch = await import('./launch');

                if (!isCurrent() || !binding.requests.has(port)) {
                    return;
                }
                const request = launch.parseGetLaunchContextMessage(event.data);
                const sendError = (code: string) => port.postMessage({
                    schemaVersion: 2, requestId: request.requestId, nonce: request.nonce,
                    type: 'PluginGetLaunchParamsError', error: { code }
                });

                if (!launch.matchesLaunchFrame(request, activationId, binding.secureLaunch, binding.documentNonce)) {
                    sendError('ACCESS_DENIED');

                    return;
                }
                try {
                    const context = await query(conference, { op: 'context', activationId: request.activationId }, 4000);

                    if (isCurrent() && binding.requests.has(port)) {
                        port.postMessage(launch.launchResult(request, context, callId, sessionId, binding.pluginId));
                    }
                } catch {
                    if (isCurrent() && binding.requests.has(port)) {
                        sendError('CONTEXT_NOT_READY');
                    }
                }
            } catch {
                // Ignore malformed requests and close the port if the launch module could not load.
            } finally {
                window.clearTimeout(timer);
                binding.requests.delete(port);
                port.close();
            }
        };

        const receiveResult = (sender: string | null | undefined, data: Record<string, unknown>) => {
            if (sender || data?.type !== 'plugin.event.v1' || data.callId !== callId
                || typeof data.activationId !== 'string' || typeof data.name !== 'string'
                || typeof data.data !== 'string' || data.data.length > 15360) {
                return;
            }
            const binding = frames.current.get(data.activationId);

            if (binding?.ready) {
                binding.element.contentWindow?.postMessage(data, '*');
            } else {
                pending.current = pending.current.filter(event => event.expiresAt >= Date.now()).slice(-63);
                pending.current.push({ activationId: data.activationId, data, expiresAt: Date.now() + 10000 });
            }
        };

        void refresh();
        const timer = window.setInterval(() => void refresh(), 5000);

        window.addEventListener('message', receive);
        conference.on(JitsiConferenceEvents.NON_PARTICIPANT_MESSAGE_RECEIVED, receiveResult);

        return () => {
            current = false;
            frames.current.forEach(closeRequests);
            requestVersion.current++;
            window.clearInterval(timer);
            window.removeEventListener('message', receive);
            conference.off(JitsiConferenceEvents.NON_PARTICIPANT_MESSAGE_RECEIVED, receiveResult);
        };
    }, [ callId, conference, refresh, store ]);

    const currentSnapshot = snapshot.callId === callId && snapshot.conference === conference;

    return (
        <PluginContext.Provider
            value = { conference && callId ? {
                activations: currentSnapshot ? snapshot.activations : [],
                canActivate: currentSnapshot && snapshot.canActivate,
                callId, catalogOpen, conference, frameReady, refresh, registerFrame, setCatalogOpen, syncFailed
            } : undefined }>
            { children }
        </PluginContext.Provider>
    );
}

export function PluginHost({ children }: { children: ReactNode; }) {
    const conference = useSelector((state: IReduxState) => state['features/base/conference'].conference);
    const enabled = useSelector((state: IReduxState) => state['features/base/config'].meetingPlugins);
    const callId = conference?.getMeetingUniqueId();

    // Keep the conference component mounted while disco is resolving the ID.
    return (
        <MeetingHost
            callId = { String(callId ?? '') }
            conference = { enabled ? conference : undefined }>
            { children }
        </MeetingHost>
    );
}
