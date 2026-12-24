import React, { ReactNode, useCallback, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import WindowIcon from './WindowIcon';

interface IProps {
    children: ReactNode;
    drawer?: boolean;
    onClose: () => void;
    title: string;
}

export default function Panel({ children, drawer, onClose, title }: IProps) {
    const { t } = useTranslation();
    const dialog = useRef<HTMLDialogElement>(null);

    useEffect(() => {
        const node = dialog.current!;

        node.showModal();

        return () => node.close();
    }, []);

    useEffect(() => {
        const node = dialog.current!;

        node.addEventListener('cancel', onClose);

        return () => node.removeEventListener('cancel', onClose);
    }, [ onClose ]);

    const closeOutside = useCallback((event: React.MouseEvent) => {
        if (event.target === event.currentTarget) {
            onClose();
        }
    }, [ onClose ]);

    return (
        <dialog
            aria-label = { title }
            className = { `meeting-plugins-dialog${drawer ? ' meeting-drawer' : ''}` }
            onClick = { closeOutside }
            ref = { dialog }>
            <div className = 'meeting-panel'>
                <header>
                    <h2>{ title }</h2>
                    <button
                        aria-label = { t('meetingPlugins.close') }
                        onClick = { onClose }
                        type = 'button'>
                        <WindowIcon name = 'close' />
                    </button>
                </header>
                <div className = 'meeting-panel-body'>{ children }</div>
            </div>
        </dialog>
    );
}
