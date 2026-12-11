/* eslint-disable react/no-multi-comp, react/jsx-no-bind */
import React, { ReactNode, createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useSelector } from 'react-redux';

import { IReduxState } from '../app/types';
import { IJitsiConference } from '../base/conference/reducer';
import { JitsiConferenceEvents } from '../base/lib-jitsi-meet';

import { IActivation, IActivationList, IPluginQuery, query } from './api';

interface IHost {
    activations: IActivation[];
    callId: string;
    canActivate: boolean;
    catalogOpen: boolean;
    conference: IJitsiConference;
    frameReady: (activationId: string) => void;
    refresh: (operation?: IPluginQuery) => Promise<void>;
    registerFrame: (activationId: string, frame: HTMLIFrameElement | null) => void;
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
    const [ snapshot, setSnapshot ] = useState<IActivationList & { callId?: string; }>({ activations: [], canActivate: false });
    const [ catalogOpen, setCatalogOpen ] = useState(false);
    const [ syncFailed, setSyncFailed ] = useState(false);
    const frames = useRef(new Map<string, HTMLIFrameElement>());
    const loaded = useRef(new Set<string>());
    const pending = useRef<Array<{ activationId: string; data: Record<string, unknown>; expiresAt: number; }>>([]);
    const context = useRef<Record<string, unknown> | undefined>(undefined);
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
                setSnapshot({ ...result, callId, activations: Array.isArray(result.activations) ? result.activations : [] });
                setSyncFailed(false);
            }
        } catch {
            if (version === requestVersion.current) {
                setSyncFailed(true);
            }
        }
    }, [ callId, conference ]);

    const registerFrame = useCallback((activationId: string, frame: HTMLIFrameElement | null) => {
        if (frame) {
            frames.current.set(activationId, frame);
        } else {
            frames.current.delete(activationId);
            loaded.current.delete(activationId);
        }
    }, []);

    const frameReady = useCallback((activationId: string) => {
        loaded.current.add(activationId);
        const frame = frames.current.get(activationId);

        pending.current = pending.current.filter(event => {
            if (event.expiresAt < Date.now()) {
                return false;
            }
            if (event.activationId === activationId) {
                frame?.contentWindow?.postMessage(event.data, '*');

                return false;
            }

            return true;
        });
    }, []);

    useEffect(() => {
        setSnapshot({ activations: [], canActivate: false });
        setCatalogOpen(false);
        setSyncFailed(false);
        context.current = undefined;
        pending.current = [];
        if (!conference || !callId) {
            return;
        }
        let current = true;
        const loadContext = () => query<Record<string, unknown>>(conference, { op: 'context' }).then(result => {
            if (current) {
                context.current = result;
            }
        }).catch(() => undefined);

        const receive = (event: MessageEvent) => {
            const data = event.data;

            if (event.origin !== 'null' || data?.type !== 'PluginGetLaunchParams'
                || typeof data.requestId !== 'string' || data.requestId.length > 128) {
                return;
            }
            const frame = Array.from(frames.current.values()).find(item => item.contentWindow === event.source);

            if (!frame) {
                return;
            }
            const respond = () => {
                if (!current || !Array.from(frames.current.values()).includes(frame)) {
                    return;
                }
                frame.contentWindow?.postMessage(context.current ? {
                    type: 'PluginGetLaunchParamsResult',
                    requestId: data.requestId,
                    data: context.current
                } : {
                    type: 'PluginGetLaunchParamsError',
                    requestId: data.requestId,
                    error: { code: 'LAUNCH_CONTEXT_NOT_READY', message: 'Meeting context is unavailable' }
                }, '*');
            };

            if (context.current) {
                respond();
            } else {
                void loadContext().then(respond);
            }
        };

        const receiveResult = (sender: string | null | undefined, data: Record<string, unknown>) => {
            if (sender || data?.type !== 'plugin.event.v1' || data.callId !== callId
                || typeof data.activationId !== 'string' || typeof data.name !== 'string'
                || typeof data.data !== 'string' || data.data.length > 15360) {
                return;
            }
            if (loaded.current.has(data.activationId)) {
                frames.current.get(data.activationId)?.contentWindow?.postMessage(data, '*');
            } else {
                pending.current = pending.current.filter(event => event.expiresAt >= Date.now()).slice(-63);
                pending.current.push({ activationId: data.activationId, data, expiresAt: Date.now() + 10000 });
            }
        };

        void loadContext();
        void refresh();
        const timer = window.setInterval(() => void refresh(), 5000);

        window.addEventListener('message', receive);
        conference.on(JitsiConferenceEvents.NON_PARTICIPANT_MESSAGE_RECEIVED, receiveResult);

        return () => {
            current = false;
            requestVersion.current++;
            window.clearInterval(timer);
            window.removeEventListener('message', receive);
            conference.off(JitsiConferenceEvents.NON_PARTICIPANT_MESSAGE_RECEIVED, receiveResult);
        };
    }, [ callId, conference, refresh ]);

    return (
        <PluginContext.Provider
            value = { conference && callId ? {
                activations: snapshot.callId === callId ? snapshot.activations : [],
                canActivate: snapshot.callId === callId && snapshot.canActivate,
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
