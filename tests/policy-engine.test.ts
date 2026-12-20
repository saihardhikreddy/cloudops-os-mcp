/**
 * Unit tests for the HCL resource extractor and the Rego-lite fallback.
 */
import { blankBlockComments, braceDelta, extractResources, runRegoLite, stripRegoComment, stripTrailingComment } from '../src/modules/terraform/policy.engine.js';

describe('HCL resource extraction', () => {
  it('ignores trailing comments on attribute lines', () => {
    const hcl = [
      'resource "aws_s3_bucket" "logs" {',
      '  bucket = "my-logs" // shared bucket',
      '  acl    = "public-read" # TODO: lock down',
      '  versioning = true',
      '}',
    ].join('\n');
    const [res] = extractResources(hcl);
    expect(res.attrs).toEqual({ bucket: 'my-logs', acl: 'public-read', versioning: 'true' });
  });

  it('keeps comment markers that are inside strings', () => {
    expect(stripTrailingComment('"http://example.com/#top" # docs')).toBe('"http://example.com/#top"');
    expect(stripTrailingComment('"say \\"#hi\\""')).toBe('"say \\"#hi\\""');
    expect(stripTrailingComment('3 // instances')).toBe('3');
  });

  it('lets a policy catch a public bucket that has a comment on the acl line', () => {
    const hcl = 'resource "aws_s3_bucket" "logs" {\n  acl = "public-read" # TODO\n}\n';
    const rego = 'package s3\ndeny[msg] {\n  input.resource.type == "aws_s3_bucket"\n  input.resource.acl == "public-read"\n  msg := "S3 bucket is public"\n}\n';
    const out = runRegoLite(extractResources(hcl), rego);
    expect(out.messages).toEqual(['S3 bucket is public (resource: aws_s3_bucket.logs)']);
  });

  it('understands Rego v1 "deny contains msg if" rules', () => {
    const hcl = 'resource "aws_s3_bucket" "logs" {\n  acl = "public-read"\n}\n';
    const rego = 'package s3\nimport rego.v1\ndeny contains msg if {\n  input.resource.acl == "public-read"\n  msg := "S3 bucket is public"\n}\n';
    const out = runRegoLite(extractResources(hcl), rego);
    expect(out.rulesEvaluated).toBe(1);
    expect(out.messages).toEqual(['S3 bucket is public (resource: aws_s3_bucket.logs)']);
  });
});

describe('real OPA runner', () => {
  // A stand-in `opa` that applies the governance policy's S3 rule the way OPA would:
  // it only fires when input.resource is a single object of that type.
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  let fakeOpa: string;

  beforeAll(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-opa-'));
    fakeOpa = path.join(dir, 'opa');
    fs.writeFileSync(fakeOpa, [
      '#!/usr/bin/env node',
      "const fs = require('fs');",
      "const input = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--input') + 1], 'utf8'));",
      "const deny = input.resource && input.resource.type === 'aws_s3_bucket' ? ['S3 needs encryption'] : [];",
      "console.log(JSON.stringify({ result: [{ expressions: [{ value: { cloudops: { governance: { deny } } } }] }] }));",
    ].join('\n'));
    fs.chmodSync(fakeOpa, 0o755);
  });

  it('evaluates each resource on its own and finds deny sets in nested packages', async () => {
    const { runRealOpa } = await import('../src/modules/terraform/policy.engine.js');
    const hcl = [
      'resource "aws_s3_bucket" "logs" {', '  bucket = "a"', '}',
      'resource "aws_instance" "web" {', '  instance_type = "t3.micro"', '}',
      'resource "aws_s3_bucket" "assets" {', '  bucket = "b"', '}',
    ].join('\n');
    const out = await runRealOpa(extractResources(hcl), 'package cloudops.governance', fakeOpa);
    expect(out.messages).toEqual([
      'S3 needs encryption (resource: aws_s3_bucket.logs)',
      'S3 needs encryption (resource: aws_s3_bucket.assets)',
    ]);
  });
});

describe('one-line resource blocks', () => {
  it('do not swallow the resources after them', () => {
    const hcl = [
      'resource "aws_s3_bucket" "empty" {}',
      'resource "aws_s3_bucket" "inline" { acl = "public-read" }',
      'resource "aws_instance" "web" {',
      '  instance_type = "m5.large"',
      '}',
    ].join('\n');
    const res = extractResources(hcl);
    expect(res.map(r => `${r.type}.${r.name}`)).toEqual(['aws_s3_bucket.empty', 'aws_s3_bucket.inline', 'aws_instance.web']);
    expect(res[0].attrs).toEqual({});
    expect(res[1].attrs).toEqual({ acl: 'public-read' });
    expect(res[2].attrs).toEqual({ instance_type: 'm5.large' });
    expect(res[2].lineStart).toBe(3);
    expect(res[1].raw).toBe('resource "aws_s3_bucket" "inline" { acl = "public-read" }');
    const rego = 'deny[msg] {\n  input.resource.type == "aws_instance"\n  contains(input.resource.instance_type, "large")\n  msg := "big"\n}\n';
    expect(runRegoLite(res, rego).messages).toEqual(['big (resource: aws_instance.web)']);
  });
});

describe('Rego-lite != on a missing attribute', () => {
  const hcl = [
    'resource "aws_s3_bucket" "unset" {',
    '  bucket = "a"',
    '}',
    'resource "aws_s3_bucket" "public" {',
    '  acl = "public-read"',
    '}',
    'resource "aws_s3_bucket" "private" {',
    '  acl = "private"',
    '}',
  ].join('\n');
  const rego = [
    'deny[msg] {',
    '  input.resource.type == "aws_s3_bucket"',
    '  input.resource.acl != "private"',
    '  msg := "acl must be private"',
    '}',
  ].join('\n');

  it('matches only buckets that set a different acl, as OPA does', () => {
    const { messages, rulesEvaluated } = runRegoLite(extractResources(hcl), rego);
    expect(rulesEvaluated).toBe(1);
    expect(messages).toEqual(['acl must be private (resource: aws_s3_bucket.public)']);
  });
});

describe('Rego-lite comments inside a rule', () => {
  const hcl = [
    'resource "aws_instance" "web" {',
    '  associate_public_ip_address = true',
    '}',
    'resource "aws_instance" "worker" {',
    '  associate_public_ip_address = false',
    '}',
  ].join('\n');
  const rego = [
    'deny[msg] {',
    '  # instances must stay in private subnets',
    '  input.resource.type == "aws_instance"',
    '  input.resource.associate_public_ip_address == true # set by the module default',
    '  msg := "no public IPs (#6)"',
    '}',
  ].join('\n');

  it('are ignored instead of making the rule unsupported', () => {
    const { messages, rulesEvaluated, rulesSkipped } = runRegoLite(extractResources(hcl), rego);
    expect(rulesSkipped).toBe(0);
    expect(rulesEvaluated).toBe(1);
    expect(messages).toEqual(['no public IPs (#6) (resource: aws_instance.web)']);
  });

  it('keep a # that is inside a string', () => {
    expect(stripRegoComment('msg := "rule #6" # why')).toBe('msg := "rule #6"');
    expect(stripRegoComment('  # whole line')).toBe('');
    expect(stripRegoComment('x == `a#b`')).toBe('x == `a#b`');
  });
});

describe('braces in comments and strings', () => {
  it('do not end a resource block early', () => {
    const hcl = [
      'resource "aws_s3_bucket" "logs" {',
      '  # old layout: tags { env = "dev" }  }',
      '  bucket = "logs-${var.env}"',
      '  acl    = "public-read" // was "private" }',
      '}',
      'resource "aws_instance" "web" {',
      '  instance_type = "m5.large"',
      '}',
    ].join('\n');
    const res = extractResources(hcl);
    expect(res.map(r => `${r.type}.${r.name}`)).toEqual(['aws_s3_bucket.logs', 'aws_instance.web']);
    expect(res[0].attrs).toEqual({ bucket: 'logs-${var.env}', acl: 'public-read' });
    expect(res[0].lineEnd).toBe(5);
    expect(res[1].lineStart).toBe(6);
  });

  it('are left out of the brace count', () => {
    expect(braceDelta('tags = {')).toBe(1);
    expect(braceDelta('name = "}{" # }')).toBe(0);
    expect(braceDelta('}  // end }')).toBe(-1);
  });
});

describe('HCL block comments', () => {
  it('hide a commented-out resource and attribute, keeping line numbers', () => {
    const hcl = [
      '/* parked until the migration',
      'resource "aws_s3_bucket" "old" {',
      '  acl = "public-read"',
      '}',
      '*/',
      'resource "aws_s3_bucket" "logs" {',
      '  acl = "private" /* was "public-read" */',
      '  /* tags = { a = "}" } */ versioning = true',
      '}',
    ].join('\n');
    const res = extractResources(hcl);
    expect(res.map(r => r.name)).toEqual(['logs']);
    expect(res[0].attrs).toEqual({ acl: 'private', versioning: 'true' });
    expect(res[0].lineStart).toBe(6);
    expect(res[0].lineEnd).toBe(9);
  });

  it('are not opened by markers in strings or line comments', () => {
    expect(blankBlockComments('path = "/*.log" # /* not a comment\nx = 1')).toBe('path = "/*.log" # /* not a comment\nx = 1');
    expect(blankBlockComments('a /* b\nc */ d')).toBe('a     \n     d');
  });
});
