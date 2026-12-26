import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getAiomuxMaxUsers, isAiomuxOneConfigPerAccount } from './env.js';

describe('AIOMux signup limit env helpers', () => {
  it('parses AIOMUX_MAX_USERS strictly as a positive integer', () => {
    assert.equal(getAiomuxMaxUsers({}), null);
    assert.equal(getAiomuxMaxUsers({ AIOMUX_MAX_USERS: '0' }), null);
    assert.equal(getAiomuxMaxUsers({ AIOMUX_MAX_USERS: '-5' }), null);
    assert.equal(getAiomuxMaxUsers({ AIOMUX_MAX_USERS: 'abc' }), null);
    assert.equal(getAiomuxMaxUsers({ AIOMUX_MAX_USERS: '300' }), 300);
    assert.equal(getAiomuxMaxUsers({ AIOMUX_MAX_USERS: ' 300 ' }), 300);
  });

  it('parses AIOMUX_ONE_CONFIG_PER_ACCOUNT boolean flag', () => {
    assert.equal(isAiomuxOneConfigPerAccount({}), false);
    assert.equal(
      isAiomuxOneConfigPerAccount({ AIOMUX_ONE_CONFIG_PER_ACCOUNT: '0' }),
      false
    );
    assert.equal(
      isAiomuxOneConfigPerAccount({ AIOMUX_ONE_CONFIG_PER_ACCOUNT: '1' }),
      true
    );
    assert.equal(
      isAiomuxOneConfigPerAccount({ AIOMUX_ONE_CONFIG_PER_ACCOUNT: 'true' }),
      true
    );
    assert.equal(
      isAiomuxOneConfigPerAccount({ AIOMUX_ONE_CONFIG_PER_ACCOUNT: ' TRUE ' }),
      true
    );
  });
});
