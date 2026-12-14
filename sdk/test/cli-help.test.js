import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  COMMAND_HELP,
  HELP,
  VERSION,
  commandHelp,
  run,
} from '../src/cli.js';

const pkg = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);

async function capture(argv) {
  let out = '';
  let err = '';
  const code = await run(argv, {
    env: {},
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
    clientFactory: () => {
      throw new Error('help/version must not build a client');
    },
  });
  return { code, out, err };
}

test('--version / -v / version print the package version', async () => {
  assert.equal(VERSION, pkg.version);
  for (const argv of [['--version'], ['-v'], ['version'],
    ['create', '--version'], ['stats', '-v']]) {
    const { code, out, err } = await capture(argv);
    assert.equal(code, 0, argv.join(' '));
    assert.equal(out, `agent-escrow ${pkg.version}\n`);
    assert.equal(err, '');
  }
});

test('top-level help mentions version and per-command help', async () => {
  for (const argv of [[], ['--help'], ['-h'], ['help']]) {
    const { code, out } = await capture(argv);
    assert.equal(code, 0, argv.join(' '));
    assert.equal(out, HELP);
  }
  assert.match(HELP, /--version/);
  assert.match(HELP, /<command> --help/);
  assert.match(HELP, /help <command>/);
});

test('every command has help via <command> --help and help <command>', async () => {
  const commands = Object.keys(COMMAND_HELP);
  // 22 reads + 3 creates + 16 simple writes + 4 milestone writes
  // + 22 other writes (reject-bid joined at interface 25); the
  // load-time guard in cli.js keeps this set equal to what the
  // parser accepts.
  assert.equal(commands.length, 72);
  for (const command of commands) {
    const text = commandHelp(command);
    assert.match(text, new RegExp(`^agent-escrow ${command} — `));
    assert.match(text, /Usage:\n {2}agent-escrow /);
    assert.match(text, /Options:/);
    for (const argv of [[command, '--help'], [command, '-h'],
      ['help', command]]) {
      const { code, out, err } = await capture(argv);
      assert.equal(code, 0, argv.join(' '));
      assert.equal(out, text);
      assert.equal(err, '');
    }
  }
});

test('command help names its required options', () => {
  assert.match(commandHelp('create'), /--seller 0x\.\.\.\s+required\./);
  assert.match(commandHelp('deliver'), /--extra-url/);
  assert.match(commandHelp('deliver'), /--file name:sha256/);
  assert.match(commandHelp('accept-settlement'), /--expected-nonce/);
  assert.match(commandHelp('stats'), /Read commands need no key\./);
  assert.match(commandHelp('create'), /send nothing unless --yes/);
});

test('help for an unknown command is a bad_args error', async () => {
  assert.equal(commandHelp('bogus'), null);
  assert.equal(commandHelp('constructor'), null);
  for (const argv of [['bogus', '--help'], ['help', 'bogus'],
    ['bogus', '--version']]) {
    const { code, out, err } = await capture(argv);
    assert.equal(code, 2, argv.join(' '));
    assert.equal(out, '');
    assert.equal(JSON.parse(err).error, 'bad_args');
    assert.match(JSON.parse(err).message, /unknown command/);
  }
});

test('help/version reject stray arguments instead of dropping them', async () => {
  for (const argv of [
    ['--help', 'extra'], ['-h', 'create'], ['--version', 'extra'],
    ['-v', 'stats'], ['version', 'extra'], ['help', 'create', 'extra'],
    ['create', '--help', '--bogus', 'x'],
    ['stats', '--version', '--limt', '5'],
    ['stats', '--help', '--version'],
    ['create', '--help', 'positional'],
  ]) {
    const { code, out, err } = await capture(argv);
    assert.equal(code, 2, argv.join(' '));
    assert.equal(out, '', argv.join(' '));
    assert.equal(JSON.parse(err).error, 'bad_args', argv.join(' '));
  }
  // Valid options alongside --help still print the help.
  const { code, out } = await capture(
    ['deal', '--deal-id', '1', '--help'],
  );
  assert.equal(code, 0);
  assert.equal(out, commandHelp('deal'));
  // The dispute reason is required, in help as in the parser.
  assert.match(commandHelp('dispute'), /--reason T\s+required\./);
  assert.doesNotMatch(commandHelp('dispute'), /\[--reason/);
});

test('repeated short flags are refused like repeated long ones', async () => {
  for (const argv of [['create', '-h', '--help'],
    ['stats', '-v', '--version']]) {
    const { code, err } = await capture(argv);
    assert.equal(code, 2, argv.join(' '));
    assert.match(JSON.parse(err).message, /was given twice/);
  }
});
