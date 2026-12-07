const { chromium } = require('playwright-core');

(async () => {
    const browser = await chromium.launch({
        channel: 'chrome',
        args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--no-sandbox']
    });
    try {
        const pages = [];
        const room = `smoke${Date.now()}`;
        for (let i = 0; i < 3; i++) {
            const context = await browser.newContext({ permissions: ['camera', 'microphone'] });
            const page = await context.newPage();
            page.on('pageerror', e => console.error('page error:', e.message));
            await page.addInitScript(() => {
                const Original = window.RTCPeerConnection;
                window.__connections = [];
                window.__candidatePorts = [];
                window.RTCPeerConnection = class extends Original {
                    constructor(...args) {
                        super(...args);
                        window.__connections.push(this);
                    }
                    setRemoteDescription(description) {
                        if (description?.sdp) {
                            window.__candidatePorts.push(...description.sdp.split('\r\n').filter(line => line.startsWith('a=candidate:')).map(line => line.split(' ')[5]));
                            const lines = description.sdp.split('\r\n').filter(line => !line.startsWith('a=candidate:') || line.split(' ')[5] === '443');
                            description = { type: description.type, sdp: lines.join('\r\n') };
                        }
                        return super.setRemoteDescription(description);
                    }
                    addIceCandidate(candidate) {
                        if (candidate?.candidate) window.__candidatePorts.push(candidate.candidate.split(' ')[5]);
                        if (candidate?.candidate && candidate.candidate.split(' ')[5] !== '443') return Promise.resolve();
                        return super.addIceCandidate(candidate);
                    }
                };
            });
            pages.push(page);
            await page.goto(`http://localhost:18080/${room}#config.prejoinConfig.enabled=false&config.p2p.enabled=false`, { timeout: 60000 });
        }
        for (const page of pages) {
            await page.waitForFunction(() => window.APP?.conference?._room?.getParticipants?.().length >= 2, null, { timeout: 90000 });
            try {
                await page.waitForFunction(() => window.__connections.some(pc => pc.connectionState === 'connected'), null, { timeout: 45000 });
            } catch (error) {
                console.log('connection states:', await page.evaluate(() => window.__connections.map(pc => ({ connection: pc.connectionState, ice: pc.iceConnectionState }))));
                console.log('candidate ports:', await page.evaluate(() => window.__candidatePorts));
                throw error;
            }
            console.log('connected participants:', await page.evaluate(() => window.APP.conference._room.getParticipants().length));
            const ports = await page.evaluate(async () => {
                const pc = window.__connections.find(p => p.connectionState === 'connected');
                const stats = await pc.getStats();
                return [...stats.values()]
                    .filter(s => s.type === 'transport' && s.selectedCandidatePairId)
                    .map(s => stats.get(stats.get(s.selectedCandidatePairId)?.remoteCandidateId)?.port)
                    .filter(Boolean);
            });
            console.log('selected remote ports:', ports);
            if (!ports.includes(443)) throw new Error('media did not use the mapped UDP port');
        }
    } finally {
        await browser.close();
    }
})().catch(err => { console.error(err); process.exit(1); });
