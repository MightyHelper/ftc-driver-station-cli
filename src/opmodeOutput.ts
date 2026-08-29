import type { OpMode } from './cliTypes';

export function sortOpModes(opModes: readonly OpMode[]) {
    return [...opModes].sort((a, b) =>
        String(a.flavor || 'UNKNOWN').localeCompare(String(b.flavor || 'UNKNOWN')) ||
        String(a.group || '').localeCompare(String(b.group || '')) ||
        String(a.name || '').localeCompare(String(b.name || ''))
    );
}

export function printOpModes(opModes: readonly OpMode[], json: boolean) {
    const sorted = sortOpModes(opModes);

    if (json) {
        console.log(JSON.stringify(sorted));
        return;
    }

    if (!sorted.length) {
        console.log('No opmodes found.');
        return;
    }

    for (const opMode of sorted) {
        const flavor = String(opMode.flavor || 'UNKNOWN').padEnd(11);
        const group = opMode.group ? `  [${opMode.group}]` : '';
        console.log(`${flavor} ${opMode.name || '(unnamed)'}${group}`);
    }
}
