/* eslint-disable react/no-multi-comp, react/jsx-no-bind */
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';


import { usePluginHost } from './PluginHost';
import { ICatalogEntry, IPluginQuery, pages, query } from './api';

export default function Catalog() {
    const host = usePluginHost();

    return host?.catalogOpen ? <PluginList /> : null;
}

function PluginList() {
    const host = usePluginHost()!;
    const { t } = useTranslation();
    const dialog = useRef<HTMLDialogElement>(null);
    const [ entries, setEntries ] = useState<ICatalogEntry[]>([]);
    const [ plugin, setPlugin ] = useState<ICatalogEntry>();
    const [ version, setVersion ] = useState('');
    const [ versions, setVersions ] = useState<string[]>([]);
    const [ permissions, setPermissions ] = useState<string[]>();
    const [ loading, setLoading ] = useState(true);
    const [ error, setError ] = useState(false);
    const [ busy, setBusy ] = useState(false);
    const [ retry, setRetry ] = useState(0);
    const { conference, setCatalogOpen } = host;
    const current = host.activations.find(entry => entry.pluginId === plugin?.id);
    const active = current && current.state !== 'FAILED' && current.state !== 'STOPPED';

    useEffect(() => {
        const node = dialog.current;

        const cancel = () => setCatalogOpen(false);

        node?.addEventListener('cancel', cancel);
        node?.showModal();

        return () => {
            node?.removeEventListener('cancel', cancel);
            node?.close();
        };
    }, [ setCatalogOpen ]);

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

    useEffect(() => {
        let cancelled = false;

        setVersions([]);
        setVersion('');
        if (plugin) {
            void pages<{ version: string; }>(conference, { op: 'versions', pluginId: plugin.id }).then(items => {
                if (!cancelled) {
                    const values = items.map(item => item.version);

                    setVersions(values);
                    setVersion(values[0] ?? '');
                }
            }).catch(() => !cancelled && setError(true));
        }

        return () => {
            cancelled = true;
        };
    }, [ conference, plugin, retry ]);

    useEffect(() => {
        let cancelled = false;

        setPermissions(undefined);
        if (plugin && version) {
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
        <dialog
            aria-labelledby = 'meeting-plugins-title'
            className = 'meeting-plugins-dialog'
            ref = { dialog }>
            <header>
                <h2 id = 'meeting-plugins-title'>{ t('meetingPlugins.title') }</h2>
                <button
                    onClick = { () => host.setCatalogOpen(false) }
                    type = 'button'>{ t('meetingPlugins.close') }</button>
            </header>
            {loading && <p role = 'status'>{ t('meetingPlugins.loading') }</p>}
            {(error || host.syncFailed) && <p role = 'alert'>
                { t('meetingPlugins.error') }
                <button
                    onClick = { () => {
                        setRetry(retry + 1);
                        void host.refresh();
                    } }
                    type = 'button'>{ t('meetingPlugins.retry') }</button>
            </p>}
            {!loading && !error && !entries.length && <p>{ t('meetingPlugins.empty') }</p>}
            <ul>
                {entries.map(item => (
                    <li key = { item.id }>
                        <button
                            aria-pressed = { plugin?.id === item.id }
                            onClick = { () => {
                                setError(false);
                                setPlugin(item);
                            } }
                            type = 'button'>
                            { item.name }
                        </button>
                        {item.description && <p>{ item.description }</p>}
                        {host.activations.find(entry => entry.pluginId === item.id)?.state}
                    </li>
                ))}
            </ul>
            {plugin && <section>
                <label>
                    { t('meetingPlugins.version') }
                    <select
                        onChange = { event => setVersion(event.target.value) }
                        value = { version }>
                        {versions.map(value => (<option
                            key = { value }
                            value = { value }>{ value }</option>))}
                    </select>
                </label>
                {permissions && <div>
                    <h3>{ t('meetingPlugins.permissions') }</h3>
                    {permissions.length ? <ul>
                        {permissions.map(value => <li key = { value }>{ value }</li>)}
                    </ul> : <p>{ t('meetingPlugins.noPermissions') }</p>}
                </div>}
                {current?.failureCode && <p role = 'alert'>{ current.failureCode }</p>}
                {host.canActivate && (active
                    ? <button
                        disabled = { busy || current.state === 'STOPPING' }
                        onClick = { () => void mutate({
                            op: 'deactivate', pluginId: plugin.id, activationId: current.activationId
                        }) }
                        type = 'button'>{ t('meetingPlugins.deactivate') }</button>
                    : <button
                        disabled = { busy || !version || !permissions }
                        onClick = { () => void mutate({ op: 'activate', pluginId: plugin.id, version }) }
                        type = 'button'>{ t('meetingPlugins.activate') }</button>)}
            </section>}
        </dialog>
    );
}
