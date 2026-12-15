const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { validationResult } = require('express-validator');

const { sanitizeStringArray, sanitizeTags, sanitizeAttachments } = require('../src/utils/sanitize');
const {
  sanitizeServices,
  sanitizeExperience,
  sanitizeEducation,
  sanitizePortfolio,
} = require('../src/utils/profileSanitizers');
const {
  createThoughtRules,
  createReplyRules,
  applyJobRules,
  composeThoughtMessage,
  normalizeResponderType,
} = require('../src/validators');

const runValidationChain = async (rules, reqOverrides = {}) => {
  const req = {
    body: {},
    params: {},
    query: {},
    headers: {},
    ...reqOverrides,
  };

  let capturedError = null;
  for (const middleware of rules) {
    await new Promise((resolve) => {
      middleware(req, {}, (err) => {
        if (err) capturedError = err;
        resolve();
      });
    });
    if (capturedError) break;
  }

  return { req, error: capturedError, result: validationResult(req) };
};

describe('Sanitizers', () => {
  it('filters invalid attachment URLs such as javascript: and vbscript:', () => {
    const cleaned = sanitizeAttachments([
      { name: 'bad.js', url: 'javascript:alert(1)' },
      { name: 'bad2.html', url: 'data:text/html,<script>alert(1)</script>' },
      { name: 'good.png', url: '/uploads/123', size: 1234 },
    ]);

    assert.equal(cleaned.length, 3);
    assert.equal(cleaned[0].url, '');
    assert.equal(cleaned[1].url, '');
    assert.equal(cleaned[2].url, '/uploads/123');
    assert.equal(cleaned[2].size, '1234');
  });

  it('deduplicates tags and falls back to category when empty', () => {
    assert.deepEqual(sanitizeTags(['  growth ', 'growth', ''], 'business'), ['growth']);
    assert.deepEqual(sanitizeTags([], 'career'), ['career']);
    assert.deepEqual(sanitizeStringArray([' a ', 'a', 42], 10, 20, { unique: true }), ['a', '42']);
  });

  it('sanitizes consultant profile sub-collections cleanly', () => {
    const services = sanitizeServices(['1-on-1 Audit', { title: 'Strategy', price: -5 }], 200);
    assert.equal(services.length, 2);
    assert.equal(services[0].price, 200);
    assert.equal(services[1].price, 150);

    assert.equal(sanitizeExperience([{ company: 'Acme', role: 'CTO' }]).length, 1);
    assert.equal(sanitizeExperience([{ period: '2020' }]).length, 0);
    assert.equal(sanitizeEducation([{ school: 'MIT', degree: 'BS' }]).length, 1);
    assert.equal(sanitizePortfolio([{ title: 'Case 1' }]).length, 1);
  });
});

describe('Express-Validator Rules', () => {
  it('allows authenticated users to omit or send null for name/email on createThought', async () => {
    const { error, req } = await runValidationChain(createThoughtRules, {
      user: { _id: '507f1f77bcf86cd799439011', name: 'Alice', email: 'alice@example.com' },
      body: {
        name: null,
        email: null,
        title: 'Launch plan',
        description: 'How do I structure my go-to-market?',
        category: 'Business Strategy',
      },
    });

    assert.equal(error, null);
    assert.equal(req.body.category, 'business');
    assert.equal(req.body.message, 'Launch plan\n\nHow do I structure my go-to-market?');
  });

  it('defaults empty, null, or General category to other in createThoughtRules', async () => {
    for (const category of [undefined, null, '', '   ', 'null', 'General', 'General Consultation']) {
      const body = {
        name: 'Alice',
        email: 'alice@example.com',
        message: 'Need quick advice',
      };
      if (category !== undefined) body.category = category;

      const { error, req } = await runValidationChain(createThoughtRules, { body });
      assert.equal(error, null);
      assert.equal(req.body.category, 'other');
    }
  });

  it('rejects composed title + description exceeding 3000 characters', async () => {
    const title = 'T'.repeat(20);
    const description = 'D'.repeat(2990);
    assert.equal(composeThoughtMessage('', { title, description }).length, 3012);

    const { error } = await runValidationChain(createThoughtRules, {
      body: {
        name: 'Alice',
        email: 'alice@example.com',
        title,
        description,
      },
    });

    assert.ok(error);
    assert.equal(error.statusCode, 400);
    assert.match(error.message, /cannot exceed 3000 characters/);
  });

  it('normalizes responderType case-insensitively in createReplyRules', async () => {
    assert.equal(normalizeResponderType('ai'), 'AI');
    assert.equal(normalizeResponderType('Consultant'), 'consultant');

    const { error, req } = await runValidationChain(createReplyRules, {
      body: {
        thought: '507f1f77bcf86cd799439011',
        message: 'Here is a step-by-step plan.',
        responderType: 'ai',
      },
    });

    assert.equal(error, null);
    assert.equal(req.body.responderType, 'AI');
  });

  it('handles "null" string safely for optional job application yearsExp', async () => {
    const { error } = await runValidationChain(applyJobRules, {
      params: { jobId: 'job-101' },
      body: { yearsExp: 'null', email: '' },
    });
    assert.equal(error, null);
  });
});
