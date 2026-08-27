import { build } from 'esbuild';

await build({
    entryPoints: ['src/cli.ts'],
    platform: 'node',
    bundle: true,
    outdir: 'build'
});
