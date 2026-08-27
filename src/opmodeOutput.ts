import type { OpMode } from './cliTypes';

export function printOpModes(opModes: readonly OpMode[], json: boolean) {
    if (json) {
        console.log(JSON.stringify(opModes));
        return;
    }

    if (!opModes.length) {
        console.log('No opmodes found.');
        return;
    }

    const sorted = [...opModes].sort((a, b) =>
        String(a.group || '').localeCompare(String(b.group || '')) || String(a.name || '').localeCompare(String(b.name || ''))
    );

    for (const opMode of sorted) {
        const flavor = String(opMode.flavor || 'UNKNOWN').padEnd(11);
        const group = opMode.group ? `  [${opMode.group}]` : '';
        console.log(`${flavor} ${opMode.name || '(unnamed)'}${group}`);
    }
}
