import React, { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useDispatch } from 'react-redux';

import ContextMenuItem from '../base/ui/components/web/ContextMenuItem';
import { setOverflowMenuVisible } from '../toolbox/actions.web';

import { usePluginHost } from './PluginHost';
import WindowIcon from './WindowIcon';

export default function PluginsButton() {
    const host = usePluginHost();
    const dispatch = useDispatch();
    const { t } = useTranslation();

    const open = useCallback(() => {
        host?.setCatalogOpen(true);
        dispatch(setOverflowMenuVisible(false));
    }, [ dispatch, host ]);

    return (
        <ContextMenuItem
            customIcon = { <WindowIcon name = 'puzzle' /> }
            onClick = { open }
            role = 'menuitem'
            testId = 'meeting-plugins-button'
            text = { t('meetingPlugins.title') } />
    );
}

