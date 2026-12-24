/* eslint-disable react/no-multi-comp, react/jsx-no-bind */
import React, { ReactNode, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDispatch, useSelector, useStore } from 'react-redux';

import { IReduxState } from '../app/types';
import Avatar from '../base/avatar/components/Avatar';
import { getLocalParticipant, getParticipantDisplayName, getScreenshareParticipantDisplayName } from '../base/participants/functions';
import { getHideSelfView } from '../base/settings/functions.any';
import { setVisibleRemoteParticipants } from '../filmstrip/actions.any';
import { setUserFilmstripWidth } from '../filmstrip/actions.web';
import Thumbnail from '../filmstrip/components/web/Thumbnail';
import { DEFAULT_FILMSTRIP_WIDTH, FILMSTRIP_TYPE, MIN_STAGE_VIEW_WIDTH } from '../filmstrip/constants';
import { LAYOUTS } from '../video-layout/constants';
import { getCurrentLayout } from '../video-layout/functions.web';

import Panel from './Panel';
import { usePluginHost } from './PluginHost';
import WindowIcon from './WindowIcon';
import { IActivation, iframeUrl } from './api';
import { Corner, Rect, Size, clamp, fit, resize } from './geometry';
import type { IPluginDocument } from './launch';


type Placement = 'grid' | 'floating' | 'minimized';
type Geometry = { mode: Placement; rect?: Rect; restoreGrid?: boolean; };
type Card = { avatarId?: string; content: ReactNode; id: string; label: string; participantId?: string; };

const defaultRect = { x: 16, y: 16, width: 320, height: 220 };
const corners: Corner[] = [ 'nw', 'ne', 'sw', 'se' ];

function PluginFrame({ activation, entry, url }: { activation: IActivation; entry?: IPluginDocument; url: string; }) {
    const host = usePluginHost();
    const register = host?.registerFrame;
    const secureLaunch = activation.ui?.secureLaunch === true;
    const ref = React.useCallback((frame: HTMLIFrameElement | null) => {
        register?.(activation.activationId, frame && {
            documentNonce: entry?.nonce, element: frame, pluginId: activation.pluginId, secureLaunch
        });
    }, [ activation.activationId, activation.pluginId, entry, register, secureLaunch ]);

    return (
        <iframe
            onLoad = { () => host?.frameReady(activation.activationId) }
            ref = { ref }
            referrerPolicy = 'no-referrer'
            sandbox = 'allow-scripts'
            src = { secureLaunch ? undefined : url }
            srcDoc = { entry?.srcDoc }
            title = { activation.ui?.title } />
    );
}

function SecurePluginFrame({ activation, url }: { activation: IActivation; url: string; }) {
    const { t } = useTranslation();
    const [ document, setDocument ] = useState<IPluginDocument>();
    const [ failed, setFailed ] = useState(false);
    const [ attempt, setAttempt ] = useState(0);

    useEffect(() => {
        const controller = new AbortController();
        const signal = AbortSignal.any([ controller.signal, AbortSignal.timeout(5000) ]);

        void import('./launch').then(({ loadPluginDocument }) => loadPluginDocument(url, signal)).then(entry => {
            if (!signal.aborted) {
                setDocument(entry);
            }
        }).catch(() => {
            if (!controller.signal.aborted) {
                setFailed(true);
            }
        });

        return () => controller.abort();
    }, [ attempt, url ]);

    if (failed) {
        return (
            <div role = 'alert'>
                <p>{ t('meetingPlugins.frameError') }</p>
                <button
                    onClick = { () => {
                        setFailed(false);
                        setAttempt(attempt + 1);
                    } }
                    type = 'button'>{ t('meetingPlugins.retry') }</button>
            </div>
        );
    }

    return document?.url === url ? <PluginFrame
        activation = { activation }
        entry = { document }
        url = { url } /> : <p role = 'status'>{ t('meetingPlugins.frameLoading') }</p>;
}

export default function MeetingWindows() {
    const host = usePluginHost();

    return host ? <Workspace key = { host.callId } /> : null;
}

function Workspace() {
    const host = usePluginHost()!;
    const { t } = useTranslation();
    const dispatch = useDispatch();
    const layout = useSelector(getCurrentLayout);
    const names = useSelector((state: IReduxState) => state['features/base/participants']);
    const local = useSelector(getLocalParticipant)?.id;
    const hideSelf = useSelector(getHideSelfView);
    const remote = useSelector((state: IReduxState) => state['features/filmstrip'].remoteParticipants);
    const active = useSelector((state: IReduxState) => state['features/filmstrip'].activeParticipants);
    const shares = useSelector((state: IReduxState) => state['features/video-layout'].remoteScreenShares);
    const store = useStore<IReduxState>();
    const [ placements, setPlacements ] = useState<Record<string, Geometry>>({});
    const [ front, setFront ] = useState<string>();
    const [ dragging, setDragging ] = useState(false);
    const [ dockTarget, setDockTarget ] = useState(false);
    const [ size, setSize ] = useState<Size>({ width: 0, height: 0 });
    const workspace = useRef<HTMLDivElement>(null);
    const dock = useRef<HTMLDivElement>(null);
    const tile = layout === LAYOUTS.TILE_VIEW;
    const [ drawer, setDrawer ] = useState(false);
    const [ preview, setPreview ] = useState<number>();
    const preferred = useSelector((state: IReduxState) => state['features/filmstrip'].width.userSet);
    const maxWidth = Math.max(size.width - MIN_STAGE_VIEW_WIDTH, Math.floor(size.width * 0.42), DEFAULT_FILMSTRIP_WIDTH);
    const width = clamp(preview ?? preferred ?? 250, DEFAULT_FILMSTRIP_WIDTH, maxWidth);
    const changeWidth = (value: number) => dispatch(setUserFilmstripWidth(clamp(value, DEFAULT_FILMSTRIP_WIDTH, maxWidth)));
    const ids = Array.from(new Set([
        ...(!hideSelf && local ? [ local ] : []),
        ...active.map(item => item.participantId),
        ...remote,
        ...shares,
        ...(names.localScreenShare ? [ names.localScreenShare.id ] : [])
    ])).filter(id => id && id !== (hideSelf ? local : '') && id !== 'local');
    const cards: Card[] = ids.map(id => ({
        avatarId: id,
        id: `media:${id}`,
        participantId: id !== local && id !== names.localScreenShare?.id ? id : undefined,
        label: shares.includes(id) || id === names.localScreenShare?.id
            ? getScreenshareParticipantDisplayName(store.getState(), id) : getParticipantDisplayName(store.getState(), id),
        content: <Thumbnail
            filmstripType = { FILMSTRIP_TYPE.MAIN }
            participantID = { id === local ? undefined : id } />
    }));

    for (const activation of host.activations) {
        if (activation.state === 'ACTIVE' && activation.ui) {
            const secure = activation.ui.secureLaunch === true;
            const url = iframeUrl(activation.ui.url, host.callId, secure ? activation.activationId : undefined);

            if (url) {
                const Frame = secure ? SecurePluginFrame : PluginFrame;

                cards.push({
                    id: `plugin:${activation.activationId}`,
                    label: activation.ui.title,
                    content: <Frame
                        activation = { activation }
                        key = { JSON.stringify([ activation.pluginId, local, url ]) }
                        url = { url } />
                });
            }
        }
    }

    const cardIds = cards.map(card => card.id).join('\n');

    useEffect(() => {
        const node = workspace.current;

        if (!node) {
            return;
        }
        const observer = new ResizeObserver(([ entry ]) => {
            setSize({ height: entry.contentRect.height, width: entry.contentRect.width });
        });

        observer.observe(node);

        return () => observer.disconnect();
    }, []);

    useEffect(() => {
        const existing = new Set(cardIds.split('\n'));

        setPlacements(current => {
            const entries = Object.entries(current).filter(([ id ]) => existing.has(id));

            return entries.length === Object.keys(current).length ? current : Object.fromEntries(entries);
        });
    }, [ cardIds ]);

    useEffect(() => {
        const node = workspace.current;

        if (!node) {
            return;
        }
        const visible = new Set<string>();
        const observer = new IntersectionObserver(entries => {
            entries.forEach(entry => {
                const participant = entry.target.getAttribute('data-participant')!;

                if (entry.isIntersecting) {
                    visible.add(participant);
                } else {
                    visible.delete(participant);
                }
            });
            dispatch(setVisibleRemoteParticipants(0, -1, undefined, Array.from(visible)));
        }, { root: node });
        const elements = node.querySelectorAll('[data-participant]');

        elements.forEach(element => observer.observe(element));
        if (!elements.length) {
            dispatch(setVisibleRemoteParticipants(0, -1));
        }

        return () => observer.disconnect();
    }, [ cardIds, dispatch, remote ]);

    const update = (id: string, value: Geometry) => {
        setPlacements(current => ({ ...current, [id]: value }));
    };

    const minimized = cards.filter(card => placements[card.id]?.mode === 'minimized');

    useEffect(() => {
        if (!minimized.length) {
            setDrawer(false);
        }
    }, [ minimized.length ]);

    const gridCount = cards.filter(card => (placements[card.id]?.mode ?? 'grid') === 'grid').length;
    const columns = Math.max(1, Math.min(gridCount, Math.ceil(Math.sqrt(gridCount * size.width / (size.height || 1)))));
    const rows = Math.max(1, Math.ceil(gridCount / columns));

    return (
        <div
            className = { `meeting-workspace${tile ? ' meeting-workspace-tiled' : ''}${dragging ? ' meeting-workspace-dragging' : ''}` }
            ref = { workspace }>
            <div
                className = 'meeting-cards'
                style = { tile ? {
                    gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
                    gridAutoRows: `minmax(116px, calc((100% - ${(rows - 1) * 8}px) / ${rows}))`
                } : { width, gridAutoRows: Math.round(width * 9 / 16) + 36 } }>
                {cards.map((card, index) => {
                    const state = placements[card.id] ?? { mode: 'grid' };
                    const initial = { ...defaultRect, x: 12 + (index % 8) * 22, y: 12 + (index % 8) * 22 };

                    return (
                        <WindowShell
                            bounds = { size }
                            card = { card }
                            dock = { dock }
                            floatingRect = { fit(state.rect ?? initial, size) }
                            front = { front === card.id }
                            key = { card.id }
                            mode = { state.mode }
                            onGeometry = { value => update(card.id, value) }
                            onInteract = { () => setFront(card.id) }
                            onPointerDrag = { setDragging }
                            onTargetDock = { setDockTarget } />
                    );
                })}
            </div>
            {!tile && gridCount > 0 && <div
                aria-label = { t('meetingPlugins.strip') }
                aria-orientation = 'vertical'
                aria-valuemax = { maxWidth }
                aria-valuemin = { DEFAULT_FILMSTRIP_WIDTH }
                aria-valuenow = { width }
                className = 'meeting-strip-grip'
                onDoubleClick = { () => changeWidth(250) }
                onKeyDown = { event => {
                    if ([ 'ArrowLeft', 'ArrowRight', 'Home', 'End' ].includes(event.key)) {
                        event.preventDefault();
                        event.stopPropagation();
                        changeWidth(({ ArrowLeft: width + 16, ArrowRight: width - 16,
                            Home: DEFAULT_FILMSTRIP_WIDTH, End: maxWidth })[event.key]!);
                    }
                } }
                onLostPointerCapture = { () => setPreview(undefined) }
                onPointerDown = { event => {
                    if (event.isPrimary && !event.button) {
                        event.currentTarget.setPointerCapture(event.pointerId);
                    }
                } }
                onPointerMove = { event => {
                    if (event.currentTarget.hasPointerCapture(event.pointerId) && workspace.current) {
                        setPreview(Math.round(workspace.current.getBoundingClientRect().right - event.clientX - 6));
                    }
                } }
                onPointerUp = { () => changeWidth(width) }
                role = 'separator'
                style = {{ right: width }}
                tabIndex = { 0 }
                title = { t('meetingPlugins.strip') } />}
            <div
                className = { `meeting-window-dock${dockTarget ? ' meeting-window-dock-target' : ''}` }
                hidden = { !minimized.length && !dragging }
                ref = { dock }>
                <button
                    aria-haspopup = 'dialog'
                    aria-label = { t('meetingPlugins.dock') }
                    onClick = { () => setDrawer(true) }
                    title = { t('meetingPlugins.dock') }
                    type = 'button'>
                    <WindowIcon name = 'dock' />
                    <span>{ minimized.length }</span>
                </button>
            </div>
            {drawer && minimized.length > 0 && <Panel
                drawer = { true }
                onClose = { () => setDrawer(false) }
                title = { t('meetingPlugins.dock') }>
                {minimized.map(card => (
                    <button
                        aria-label = { t('meetingPlugins.restore', { window: card.label }) }
                        className = 'meeting-restore'
                        key = { card.id }
                        onClick = { () => {
                            const state = placements[card.id];

                            update(card.id, { mode: state.restoreGrid ? 'grid' : 'floating', rect: state.rect });
                            setFront(card.id);
                            setDrawer(false);
                        } }
                        title = { t('meetingPlugins.restore', { window: card.label }) }
                        type = 'button'>
                        {card.avatarId ? <Avatar
                            participantId = { card.avatarId }
                            size = { 36 } /> : <span className = 'meeting-puzzle'><WindowIcon name = 'puzzle' /></span>}
                        <strong>{ card.label }</strong>
                        <WindowIcon name = 'restore' />
                    </button>
                ))}
            </Panel>}
        </div>
    );
}

interface IShellProps {
    bounds: Size;
    card: Card;
    dock: React.RefObject<HTMLDivElement>;
    floatingRect: Rect;
    front: boolean;
    mode: Placement;
    onGeometry: (geometry: Geometry) => void;
    onInteract: () => void;
    onPointerDrag: (dragging: boolean) => void;
    onTargetDock: (hovering: boolean) => void;
}

function WindowShell({
    bounds, card, dock, floatingRect, front, mode, onGeometry, onInteract, onPointerDrag, onTargetDock
}: IShellProps) {
    const { t } = useTranslation();
    const toggleLabel = t(mode === 'floating' ? 'meetingPlugins.attach' : 'meetingPlugins.detach');
    const gesture = useRef<{ corner?: Corner; initial: Rect; originalMode: Placement; x: number; y: number; }>();

    const overDock = (e: React.PointerEvent) => {
        const target = dock.current?.getBoundingClientRect();

        return Boolean(target && e.clientX >= target.left && e.clientX <= target.right
            && e.clientY >= target.top && e.clientY <= target.bottom);
    };

    const start = (e: React.PointerEvent<HTMLElement>, corner?: Corner) => {
        if (e.button !== 0 || !e.isPrimary || (!corner && (e.target as HTMLElement).closest('button'))) {
            return;
        }
        const shell = e.currentTarget.closest('.meeting-window')?.getBoundingClientRect();
        const field = e.currentTarget.closest('.meeting-workspace')?.getBoundingClientRect();

        if (!shell || !field) {
            return;
        }
        const initial = mode === 'grid' ? fit({
            ...defaultRect,
            x: e.clientX - field.left - clamp(e.clientX - shell.left, 16, defaultRect.width - 16),
            y: shell.top - field.top
        }, bounds) : floatingRect;

        e.currentTarget.setPointerCapture(e.pointerId);
        gesture.current = { corner, initial, originalMode: mode, x: e.clientX, y: e.clientY };
        onInteract();
    };

    const move = (e: React.PointerEvent<HTMLElement>) => {
        const current = gesture.current;

        if (current) {
            const dx = e.clientX - current.x;
            const dy = e.clientY - current.y;

            if (Math.abs(dx) + Math.abs(dy) >= 3 || mode === 'floating') {
                onPointerDrag(true);
                onTargetDock(!current.corner && overDock(e));
                onGeometry({ mode: 'floating', rect: resize(current.initial, bounds, dx, dy, current.corner) });
            }
        }
    };

    const end = (e: React.PointerEvent<HTMLElement>) => {
        if (gesture.current) {
            if (e.type === 'pointercancel') {
                onGeometry({ mode: gesture.current.originalMode, rect: gesture.current.initial });
            } else if (!gesture.current.corner && overDock(e)) {
                onGeometry({ mode: 'minimized', rect: floatingRect, restoreGrid: gesture.current.originalMode === 'grid' });
            }
            gesture.current = undefined;
            onPointerDrag(false);
            onTargetDock(false);
        }
    };

    const keyboard = (e: React.KeyboardEvent, corner?: Corner) => {
        if (e.target !== e.currentTarget) {
            return;
        }
        const delta = e.shiftKey ? 32 : 8;
        const directions: Record<string, [number, number]> = {
            ArrowLeft: [ -delta, 0 ], ArrowUp: [ 0, -delta ],
            ArrowRight: [ delta, 0 ], ArrowDown: [ 0, delta ]
        };
        const steps = directions[e.key];

        if (steps) {
            e.preventDefault();
            onInteract();
            onGeometry({ mode: 'floating', rect: resize(floatingRect, bounds, ...steps, corner) });
        } else if (e.key === 'Escape' && mode === 'floating') {
            onGeometry({ mode: 'grid', rect: floatingRect });
        }
    };

    return (
        <section
            aria-label = { card.label }
            className = { `meeting-window meeting-window-${mode}${front ? ' meeting-window-front' : ''}` }
            data-participant = { card.participantId }
            onPointerDownCapture = { onInteract }
            style = { mode === 'floating' ? {
                left: floatingRect.x, top: floatingRect.y, width: floatingRect.width, height: floatingRect.height
            } : undefined }>
            <header
                aria-label = { t('meetingPlugins.move') }
                onKeyDown = { e => keyboard(e) }
                onPointerCancel = { end }
                onPointerDown = { e => start(e) }
                onPointerMove = { move }
                onPointerUp = { end }
                tabIndex = { 0 }>
                <span title = { card.label }>{ card.label }</span>
                <button
                    aria-label = { toggleLabel }
                    onClick = { () => {
                        onInteract();
                        onGeometry({ mode: mode === 'floating' ? 'grid' : 'floating', rect: floatingRect });
                    } }
                    title = { toggleLabel }
                    type = 'button'>
                    <WindowIcon name = { mode === 'floating' ? 'attach' : 'detach' } />
                </button>
                <button
                    aria-label = { t('meetingPlugins.minimize') }
                    onClick = { () => onGeometry({ mode: 'minimized', rect: floatingRect, restoreGrid: mode === 'grid' }) }
                    title = { t('meetingPlugins.minimize') }
                    type = 'button'>
                    <WindowIcon name = 'minimize' />
                </button>
            </header>
            <div className = 'meeting-window-content'>{ card.content }</div>
            {mode === 'floating' && corners.map(corner => (
                <button
                    aria-label = { t(`meetingPlugins.resize.${corner}`) }
                    className = { `meeting-window-handle meeting-window-handle-${corner}` }
                    key = { corner }
                    onKeyDown = { e => keyboard(e, corner) }
                    onPointerCancel = { end }
                    onPointerDown = { e => {
                        e.stopPropagation();
                        start(e, corner);
                    } }
                    onPointerMove = { move }
                    onPointerUp = { end }
                    type = 'button' />
            ))}
        </section>
    );
}
