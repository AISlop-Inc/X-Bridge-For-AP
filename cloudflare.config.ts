import { bindings, defineConfig, exports as classes } from 'cf/config';
import * as entrypoint from './src/worker.ts' with { type: 'cf-worker' };

export default defineConfig({
    worker: {
        name: 'typeany-x-bridge',
        entrypoint,
        compatibilityDate: '2026-12-14',
        compatibilityFlags: ['nodejs_compat', 'fetch_redirect_error'],
        domains: ['x.7si.app'],
        workersDev: false,
        previewUrls: false,
        observability: { enabled: true, headSamplingRate: 0.1 },
        exports: {
            default: classes.worker(),
            BridgeStore: classes.durableObject({ storage: 'sqlite' }),
        },
        env: {
            BRIDGE_ORIGIN: bindings.text('https://x.7si.app'),
        },
    },
});
