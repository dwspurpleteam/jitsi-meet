/* eslint-disable react/no-multi-comp, react/jsx-no-bind */
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import Panel from './Panel';
import { usePluginHost } from './PluginHost';
import WindowIcon from './WindowIcon';
import { IActivation, ICatalogEntry, IPluginQuery, pages, query } from './api';


export default function PluginList() {
    const host = usePluginHost()!;
    const { conference } = host;
    const { t } = useTranslation();
    const [ entries, setEntries ] = useState<ICatalogEntry[]>([]);
    const [ expanded, setExpanded ] = useState<string>();
    const [ loading, setLoading ] = useState(true);
    const [ error, setError ] = useState(false);
    const [ retry, setRetry ] = useState(0);

    useEffect(() => {
        let cancelled = false;

        setLoading(true);
        setError(false);
        void pages<ICatalogEntry>(conference, { op: 'catalog' }).then(items => {
            if (!cancelled) {
                setEntries(items);
            }
        }).catch(() => !cancelled && setError(true)).finally(() => !cancelled && setLoading(false));

        return () => {
            cancelled = true;
        };
    }, [ conference, retry ]);

    return (
        <Panel
            onClose = { () => host.setCatalogOpen(false) }
            title = { t('meetingPlugins.title') }>
            {loading && <p role = 'status'>{ t('meetingPlugins.loading') }</p>}
            {(error || host.syncFailed) && <Failure
                onRetry = { () => {
                    setRetry(retry + 1);
                    void host.refresh();
                } } />}
            {!loading && !error && !entries.length && <p>{ t('meetingPlugins.empty') }</p>}
            {entries.map(item => {
                const open = expanded === item.id;
                const current = host.activations.find(entry => entry.pluginId === item.id);
                const state = current?.state;
                const id = `plugin-details-${item.id}`;

                return (
                    <section
                        className = 'meeting-plugin'
                        data-state = { state }
                        key = { item.id }>
                        <button
                            aria-controls = { id }
                            aria-expanded = { open }
                            aria-label = { item.name }
                            onClick = { () => setExpanded(open ? undefined : item.id) }
                            type = 'button'>
                            <span className = 'meeting-puzzle'><WindowIcon name = 'puzzle' /></span>
                            <strong>{ item.name }</strong>
                            {state && state !== 'STOPPED' && <span
                                className = 'meeting-state'
                                role = 'status'>
                                { t(`meetingPlugins.states.${state}`, { defaultValue: t('meetingPlugins.pending') }) }
                            </span>}
                            <WindowIcon name = 'chevron' />
                        </button>
                        <div
                            hidden = { !open }
                            id = { id }>
                            {open && <Details
                                current = { current }
                                plugin = { item } />}
                        </div>
                    </section>
                );
            })}
        </Panel>
    );
}

function Failure({ onRetry }: { onRetry: () => void; }) {
    const { t } = useTranslation();

    return (
        <p role = 'alert'>
            { t('meetingPlugins.error') }
            <button
                onClick = { onRetry }
                type = 'button'>{ t('meetingPlugins.retry') }</button>
        </p>
    );
}

function Details({ current, plugin }: { current?: IActivation; plugin: ICatalogEntry; }) {
    const host = usePluginHost()!;
    const { conference } = host;
    const { t } = useTranslation();
    const [ selected, setSelected ] = useState('');
    const [ versions, setVersions ] = useState<string[]>([]);
    const [ permissions, setPermissions ] = useState<string[]>();
    const [ error, setError ] = useState(false);
    const [ busy, setBusy ] = useState(false);
    const [ retry, setRetry ] = useState(0);
    const active = current && current.state !== 'FAILED' && current.state !== 'STOPPED';
    const version = active ? current.pluginVersion : selected || versions[0];

    useEffect(() => {
        let cancelled = false;

        setVersions([]);
        if (!active) {
            void pages<{ version: string; }>(conference, { op: 'versions', pluginId: plugin.id }).then(items => {
                if (!cancelled) {
                    const values = items.map(item => item.version);

                    setVersions(values);
                    setSelected(previous => values.includes(previous) ? previous : values[0] ?? '');
                    setError(!values.length);
                }
            }).catch(() => !cancelled && setError(true));
        }

        return () => {
            cancelled = true;
        };
    }, [ active, conference, plugin, retry ]);

    useEffect(() => {
        let cancelled = false;

        setPermissions(undefined);
        if (version) {
            const pluginId = plugin.id;

            void query<Record<string, any>>(conference, { op: 'manifest', pluginId, version }).then(manifest => {
                if (manifest['plugin-id'] !== pluginId || manifest['plugin-version'] !== version) {
                    throw new Error('Manifest does not match the selected release');
                }
                const backend = manifest.backend;
                const values = [
                    backend?.['initial-state'],
                    backend?.events?.['available-event-types'],
                    backend?.events?.['available-event-groups'],
                    backend?.media?.input,
                    backend?.media?.output,
                    backend?.actions
                ].flat().filter((value): value is string => typeof value === 'string');

                if (!cancelled) {
                    setPermissions(Array.from(new Set(values)));
                }
            }).catch(() => !cancelled && setError(true));
        }

        return () => {
            cancelled = true;
        };
    }, [ conference, plugin, retry, version ]);

    const mutate = async (operation: IPluginQuery) => {
        setBusy(true);
        setError(false);
        try {
            await host.refresh(operation);
        } catch {
            setError(true);
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className = 'meeting-details'>
            {plugin.description && <p>{ plugin.description }</p>}
            {version && <label>
                { t('meetingPlugins.version') }
                {active ? <strong>{ version }</strong> : <select
                    onChange = { event => {
                        setPermissions(undefined);
                        setError(false);
                        setSelected(event.target.value);
                    } }
                    value = { version }>
                    {versions.map(value => (<option
                        key = { value }
                        value = { value }>{ value }</option>))}
                </select>}
            </label>}
            {error && <Failure
                onRetry = { () => {
                    setError(false);
                    setRetry(retry + 1);
                    void host.refresh();
                } } />}
            {!permissions && !error && <p role = 'status'>{ t('meetingPlugins.frameLoading') }</p>}
            {permissions && <div>
                <h3>{ t('meetingPlugins.permissions') }</h3>
                {permissions.length ? <ul>
                    {permissions.map(value => (
                        <li
                            key = { value }
                            title = { value }>
                            { t(`meetingPlugins.access.${value.replaceAll('.', '_')}`, { defaultValue: value }) }
                        </li>
                    ))}
                </ul> : <p>{ t('meetingPlugins.noPermissions') }</p>}
            </div>}
            {current?.failureCode && <p role = 'alert'>{ current.failureCode }</p>}
            {host.canActivate && (active
                ? <button
                    className = 'meeting-stop'
                    disabled = { busy || current.state === 'STOPPING' }
                    onClick = { () => void mutate({
                        op: 'deactivate', pluginId: plugin.id, activationId: current.activationId
                    }) }
                    type = 'button'>{ t('meetingPlugins.deactivate') }</button>
                : <button
                    disabled = { busy || !version || !permissions || error }
                    onClick = { () => void mutate({ op: 'activate', pluginId: plugin.id, version }) }
                    type = 'button'>{ t('meetingPlugins.activate') }</button>)}
        </div>
    );
}
