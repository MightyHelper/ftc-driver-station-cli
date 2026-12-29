import { strict as assert } from 'node:assert';
import { parseArgs } from './cliArgs';
import { rawTelemetryLines, isIdleTelemetry, printTelemetry } from './telemetryRenderer';

const packet = { timestamp: '', tag: '', robotState: 'Running', strings: {}, numbers: {} };
assert.equal(parseArgs(['telemetry', '--suppress-idle-telemetry']).options.suppressIdleTelemetry, true);
assert.equal(parseArgs(['telemetry', '--hide-line-numbers']).options.hideLineNumbers, true);
assert.equal(parseArgs(['telemetry', '--raw-lines']).options.rawLines, true);
assert.throws(() => parseArgs(['telemetry', '--raw-lines', '--json']));
assert.deepEqual(rawTelemetryLines({ ...packet, strings: { '\x00': '', '\x00ƀ': 'voltage,current', '\x00Ɓ': '12,0', '$Robot$Battery$Level$': '12' } }), ['voltage,current', '12,0']);
assert.deepEqual(rawTelemetryLines({ ...packet, tag: '$Robot$Battery$Level$', strings: { '\x00ƀ': '12' } }), []);
assert.equal(isIdleTelemetry(packet), true);
assert.equal(isIdleTelemetry({ ...packet, tag: 'telemetry' }), true);
assert.equal(isIdleTelemetry({ ...packet, tag: 'telemetry', strings: { '$internal$': 'hidden' } }), true);
assert.equal(isIdleTelemetry({ ...packet, tag: 'telemetry', strings: { message: 'visible' } }), false);
assert.equal(isIdleTelemetry({ ...packet, tag: '$System$None$', strings: { '$System$None$': '' } }), true);
assert.equal(isIdleTelemetry({ ...packet, strings: { 'ƀ': 'Status : Robot is stopped' } }), true);
assert.equal(isIdleTelemetry({ ...packet, strings: { 'ƀ': 'Status : Robot is stopped', speed: '1' } }), false);
assert.equal(isIdleTelemetry({ ...packet, tag: '$System$Error$', strings: { '$System$Error$': '' } }), false);
assert.equal(isIdleTelemetry({ ...packet, numbers: { speed: 1 } }), false);

const output: string[] = [];
const log = console.log;
try {
    console.log = (message: string) => output.push(message);
    printTelemetry({ ...packet, strings: { 'ƀ': '', 'Ɓ': 'first', 'Ƃ': '', 'ƃ': '', 'Ƅ': '', '̀': 'higher', normal: 'value' } }, false);
} finally {
    console.log = log;
}
assert.deepEqual(output.slice(1), ['  0: ', '  1: first', '  2: ', '  3: ', '  4: ', '  384: higher', '  normal: value']);
output.length = 0;
try {
    console.log = (message: string) => output.push(message);
    printTelemetry({ ...packet, strings: { 'Ɓ': 'first', normal: 'value' } }, false, true);
} finally {
    console.log = log;
}
assert.deepEqual(output.slice(1), ['  first', '  normal: value']);
