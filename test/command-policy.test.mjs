import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isRoutineCommand } from '../src/domain/command-policy.mjs';

describe('isRoutineCommand', () => {
  it('allows routine git read commands', () => {
    assert.equal(isRoutineCommand('git status'), true);
    assert.equal(isRoutineCommand('git status --short -b'), true);
    assert.equal(isRoutineCommand('git diff'), true);
    assert.equal(isRoutineCommand('git diff --staged --stat'), true);
    assert.equal(isRoutineCommand('git log -n 10 --oneline'), true);
    assert.equal(isRoutineCommand('git show HEAD~1 --format=%H'), true);
  });

  it('rejects git --output, --ext-diff, and non-read git subcommands', () => {
    assert.equal(isRoutineCommand('git diff --output out.patch'), false);
    assert.equal(isRoutineCommand('git diff --output=out.patch'), false);
    assert.equal(isRoutineCommand('git log --output=log.txt'), false);
    assert.equal(isRoutineCommand('git show --ext-diff HEAD'), false);
    assert.equal(isRoutineCommand('git diff --ext-diff=evil'), false);
    assert.equal(isRoutineCommand('git'), false);
    assert.equal(isRoutineCommand('git commit -m "msg"'), false);
    assert.equal(isRoutineCommand('git push'), false);
    assert.equal(isRoutineCommand('git checkout main'), false);
    assert.equal(isRoutineCommand('git -c diff.external=evil diff'), false);
  });

  it('allows npm test and npm run test/build/lint only', () => {
    assert.equal(isRoutineCommand('npm test'), true);
    assert.equal(isRoutineCommand('npm test -- --watch=false'), true);
    assert.equal(isRoutineCommand('npm run test'), true);
    assert.equal(isRoutineCommand('npm run build'), true);
    assert.equal(isRoutineCommand('npm run lint'), true);
    assert.equal(isRoutineCommand('npm run lint -- --quiet'), true);

    assert.equal(isRoutineCommand('npm install'), false);
    assert.equal(isRoutineCommand('npm t'), false);
    assert.equal(isRoutineCommand('npm run'), false);
    assert.equal(isRoutineCommand('npm run dev'), false);
    assert.equal(isRoutineCommand('npm run start'), false);
  });

  it('allows node --test and rejects other node invocations', () => {
    assert.equal(isRoutineCommand('node --test'), true);
    assert.equal(isRoutineCommand('node --test test/command-policy.test.mjs'), true);
    assert.equal(isRoutineCommand('node --test --test-name-pattern=routine test/*.test.mjs'), true);

    assert.equal(isRoutineCommand('node'), false);
    assert.equal(isRoutineCommand('node script.mjs'), false);
    assert.equal(isRoutineCommand('node -e "console.log(1)"'), false);
    assert.equal(isRoutineCommand('node -e "console.log(1)" --test'), false);
  });

  it('allows cargo test/build/check and rejects other cargo subcommands', () => {
    assert.equal(isRoutineCommand('cargo test'), true);
    assert.equal(isRoutineCommand('cargo test --workspace'), true);
    assert.equal(isRoutineCommand('cargo build --release'), true);
    assert.equal(isRoutineCommand('cargo check --all-targets'), true);

    assert.equal(isRoutineCommand('cargo'), false);
    assert.equal(isRoutineCommand('cargo run'), false);
    assert.equal(isRoutineCommand('cargo install foo'), false);
    assert.equal(isRoutineCommand('cargo clean'), false);
  });

  it('allows cd and && chaining when every part passes', () => {
    assert.equal(isRoutineCommand('cd repo && npm test'), true);
    assert.equal(isRoutineCommand('cd "my repo" && git status && cargo check'), true);
    assert.equal(
      isRoutineCommand('cd C:\\Users\\jorge\\source\\repos\\relie-core && node --test test/command-policy.test.mjs'),
      true,
    );
    assert.equal(isRoutineCommand('git status&&npm run build'), true);
  });

  it('rejects malformed && chains or chains with a disallowed part', () => {
    assert.equal(isRoutineCommand('&& npm test'), false);
    assert.equal(isRoutineCommand('npm test &&'), false);
    assert.equal(isRoutineCommand('npm test && && git status'), false);
    assert.equal(isRoutineCommand('npm test &&& git status'), false);
    assert.equal(isRoutineCommand('cd repo && rm -rf .'), false);
    assert.equal(isRoutineCommand('git status && npm run deploy'), false);
  });

  it('rejects other shell operators, redirects, substitutions, and newlines', () => {
    assert.equal(isRoutineCommand('git status; ls'), false);
    assert.equal(isRoutineCommand('git status | cat'), false);
    assert.equal(isRoutineCommand('git status || true'), false);
    assert.equal(isRoutineCommand('git status &'), false);
    assert.equal(isRoutineCommand('(git status)'), false);

    assert.equal(isRoutineCommand('git status > out.txt'), false);
    assert.equal(isRoutineCommand('git status >> out.txt'), false);
    assert.equal(isRoutineCommand('git status < in.txt'), false);
    assert.equal(isRoutineCommand('npm test 2>&1'), false);

    assert.equal(isRoutineCommand('git log $(whoami)'), false);
    assert.equal(isRoutineCommand('git log "$(whoami)"'), false);
    assert.equal(isRoutineCommand("git log '$(whoami)'"), false);
    assert.equal(isRoutineCommand('cd $HOME && npm test'), false);
    assert.equal(isRoutineCommand('git log `whoami`'), false);

    assert.equal(isRoutineCommand('git status\nrm -rf /'), false);
    assert.equal(isRoutineCommand('git status\r\nnpm test'), false);
  });

  it('rejects empty, non-string, and unclosed-quote inputs', () => {
    assert.equal(isRoutineCommand(''), false);
    assert.equal(isRoutineCommand('   \t '), false);
    assert.equal(isRoutineCommand(null), false);
    assert.equal(isRoutineCommand(undefined), false);
    assert.equal(isRoutineCommand(42), false);
    assert.equal(isRoutineCommand('cd "unclosed && npm test'), false);
    assert.equal(isRoutineCommand("git show 'unclosed"), false);
  });
});
