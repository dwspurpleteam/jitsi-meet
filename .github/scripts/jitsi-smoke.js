const { chromium } = require('playwright-core');

(async () => {
    const browser = await chromium.launch({
        channel: 'chrome',
        args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--no-sandbox']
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
                window.RTCPeerConnection = class extends Original {
                    constructor(...args) {
                        super(...args);
                        window.__connections.push(this);
                    }
                };
            });
            pages.push(page);
            await page.goto(`http://localhost:18080/${room}#config.prejoinConfig.enabled=false&config.p2p.enabled=false`, { timeout: 60000 });
        }
        for (const page of pages) {
            await page.waitForFunction(() => window.APP?.conference?._room?.getParticipants?.().length >= 2, null, { timeout: 90000 });
            await page.waitForFunction(() => window.__connections.some(pc => pc.connectionState === 'connected'), null, { timeout: 90000 });
            console.log('connected participants:', await page.evaluate(() => window.APP.conference._room.getParticipants().length));
        }
    } finally {
        await browser.close();
    }
})().catch(err => { console.error(err); process.exit(1); });
