import test from 'node:test';
import assert from 'node:assert/strict';
import { approvedExternalUrl, classifyExternalUrl } from '../src/main/external-links.js';

const FIRST_PARTY = [
  'https://blackfrostai.com/frostbyte/terms',
  'https://blackfrostai.com/frostbyte/privacy',
  'https://blackfrostai.com/frostbyte/downloads',
  'https://github.com/Blackfrost-AI/FrostByte-App',
];

test('external handoff permits exact community links and canonical HuggingFace model pages', () => {
  for (const url of FIRST_PARTY) {
    assert.equal(approvedExternalUrl(url), url);
    assert.deepEqual(classifyExternalUrl(url), { url, requiresNativeReview: false });
  }
  assert.equal(approvedExternalUrl('https://huggingface.co/owner/model'), 'https://huggingface.co/owner/model');
  assert.deepEqual(classifyExternalUrl('https://huggingface.co/owner/model'), {
    url: 'https://huggingface.co/owner/model', requiresNativeReview: true,
  });
  for (const value of [
    'http://huggingface.co/owner/model',
    'https://user:secret@huggingface.co/owner/model',
    'https://huggingface.co/owner/model?local-path=%2FUsers%2Fperson',
    'https://huggingface.co/owner/model#private-state',
    'https://huggingface.co/owner/model/files',
    'https://huggingface.co/owner/%2e%2e',
    'https://huggingface.co/owner%2Fother/model',
    'file:///etc/passwd',
    'mailto:someone@example.com',
  ]) assert.throws(() => approvedExternalUrl(value), /Only official/);
  // A lookalike host is still a generic web URL: the native review shows the
  // exact destination, so it is allowed without being treated as Hugging Face.
  assert.deepEqual(classifyExternalUrl('https://huggingface.co.evil.example/owner/model'), {
    url: 'https://huggingface.co.evil.example/owner/model', requiresNativeReview: true,
  });
});

test('generated model-card links use deep Hugging Face paths or reviewed https destinations', () => {
  const deep = [
    'https://huggingface.co/owner/model/blob/0123456789abcdef/config.json',
    'https://huggingface.co/owner/model/blob/main/docs/readme.md',
    'https://huggingface.co/owner/model/resolve/main/model.safetensors?download=true',
    'https://huggingface.co/docs',
    'https://huggingface.co/docs/transformers/index',
  ];
  for (const url of deep) {
    assert.equal(approvedExternalUrl(url), url);
    assert.deepEqual(classifyExternalUrl(url), { url, requiresNativeReview: true });
  }

  for (const url of ['https://example.com/docs', 'https://arxiv.org/abs/2401.00001', 'https://github.com/org/repo#readme']) {
    assert.equal(approvedExternalUrl(url), url);
    assert.deepEqual(classifyExternalUrl(url), { url, requiresNativeReview: true });
  }
  for (const value of [
    'http://example.com/docs',
    'https://user:secret@example.com/docs',
    'https://example.com:8443/docs',
    'https://example/docs',
    'https://' + 'a'.repeat(5000) + '.example/x',
  ]) assert.throws(() => approvedExternalUrl(value), /Only official/);
});

test('official publication receipts are exact-origin, exact-path and need no second review', () => {
  const digest = 'a'.repeat(64);
  for (const origin of ['https://frostnet.si', 'https://frostnet-si.web.app']) {
    const url = `${origin}/releases/${digest}`;
    assert.deepEqual(classifyExternalUrl(url), { url, requiresNativeReview: false });
    assert.equal(approvedExternalUrl(url), url);
    assert.throws(() => approvedExternalUrl(`${origin}/releases/not-a-digest`), /Only official/);
    assert.throws(() => approvedExternalUrl(`${origin}/other/${digest}`), /Only official/);
  }
});

test('pre-acceptance external handoff is limited to the legal and community allowlist', () => {
  assert.equal(approvedExternalUrl('https://blackfrostai.com/frostbyte/terms', { accepted: false }), 'https://blackfrostai.com/frostbyte/terms');
  assert.throws(() => approvedExternalUrl('https://huggingface.co/owner/model', { accepted: false }), /before acceptance/);
  assert.throws(() => approvedExternalUrl('https://example.com/docs', { accepted: false }), /before acceptance/);
});

test('frostbyte.si console handoffs are exact-match and post-acceptance only', () => {
  for (const path of ['/admin', '/dashboard', '/account', '/frostnet', '/pricing']) {
    const url = `https://frostbyte.si${path}`;
    assert.equal(approvedExternalUrl(url), url);
    assert.equal(classifyExternalUrl(url).requiresNativeReview, false);
    assert.throws(() => approvedExternalUrl(url, { accepted: false }), /before acceptance/);
  }
  for (const value of [
    'https://frostbyte.si/admin?next=/evil',
    'https://frostbyte.si/dashboard#fragment',
    'https://user:secret@frostbyte.si/account',
    'https://frostbyte.si:8443/frostnet',
    'http://frostbyte.si/pricing',
    'https://frostbyte.si/admin/extra',
    'https://frostbyte.si/',
  ]) assert.throws(() => approvedExternalUrl(value), /Only official/);
  // A lookalike host is not treated as official, but a generic https link is
  // allowed; the native review shows the exact destination before opening.
  assert.deepEqual(classifyExternalUrl('https://frostbyte.si.evil.example/admin'), {
    url: 'https://frostbyte.si.evil.example/admin', requiresNativeReview: true,
  });
});