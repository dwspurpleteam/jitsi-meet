import React from 'react';

import MainFilmstrip from '../../../filmstrip/components/web/MainFilmstrip';
import ScreenshareFilmstrip from '../../../filmstrip/components/web/ScreenshareFilmstrip';
import StageFilmstrip from '../../../filmstrip/components/web/StageFilmstrip';
import MeetingWindows from '../../../meeting-plugins/MeetingWindows';
import { usePluginHost } from '../../../meeting-plugins/PluginHost';


export default function ConferenceFilmstrips() {
    const host = usePluginHost();

    return host ? <MeetingWindows /> : (
        <>
            <StageFilmstrip />
            <ScreenshareFilmstrip />
            <MainFilmstrip />
        </>
    );
}
