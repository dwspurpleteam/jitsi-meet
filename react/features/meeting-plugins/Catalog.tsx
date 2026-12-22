import React, { Suspense, lazy } from 'react';

import { usePluginHost } from './PluginHost';

const PluginList = lazy(() => import('./PluginList'));

export default function Catalog() {
    const host = usePluginHost();

    return host?.catalogOpen ? (
        <Suspense fallback = { null }>
            <PluginList />
        </Suspense>
    ) : null;
}
