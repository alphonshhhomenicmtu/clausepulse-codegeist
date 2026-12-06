import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { describe, expect, it } from 'vitest';
import { auditContractClauses } from '../src/contracts/clauseAnalyzer.js';
import { parseUtcDate } from '../src/contracts/renewalScheduler.js';
import {
  handler,
  mcpAuditContractClauses,
  mcpBuildCfoApprovalMemo,
  mcpForecastRenewalExposure,
  mcpQueryVendorGraph
} from '../src/resolvers/index.js';

const audit = (contractText: string, annualSpendUsd?: number) =>
  auditContractClauses({ vendorName: 'Probe', contractText, annualSpendUsd });
const ruleIds = (text: string) => audit(text).findings.map((f) => f.ruleId);

describe('clause numbers are read whole, never split into a smaller compliant value', () => {
  it('flags a 100% renewal price increase instead of reading it as 0%', () => {
    const result = audit('Renewal price increase of 100% applies at each anniversary.');
    expect(result.findings.map((f) => f.ruleId)).toContain('PRICE_UPLIFT_EXCESS');
    expect(result.passedChecks.join(' ')).not.toMatch(/uplift \(0%\)/);
  });

  it('flags an uplift written number-first, e.g. "a 150% uplift on renewal"', () => {
    expect(ruleIds('Supplier may apply a 150% uplift on renewal.')).toContain('PRICE_UPLIFT_EXCESS');
  });

  it('flags a 1000-day auto-renewal notice window instead of reading it as 0 days', () => {
    const result = audit('This Agreement automatically renews unless notice is given 1000 days prior.');
    const trap = result.findings.find((f) => f.ruleId === 'AUTO_RENEWAL_TRAP');
    expect(trap?.severity).toBe('CRITICAL');
    expect(result.passedChecks.join(' ')).not.toMatch(/\(0 days\)/);
  });

  it('accepts a 100-month liability cap instead of reading it as 0 months', () => {
    expect(ruleIds('Supplier aggregate liability shall not exceed 100 months of fees.')).not.toContain(
      'UNCAPPED_LIABILITY'
    );
  });

  it('keeps flagging genuine short values', () => {
    expect(ruleIds('Aggregate liability shall not exceed 3 months of fees.')).toContain('UNCAPPED_LIABILITY');
    expect(ruleIds('Renewal fees may increase by 7% per year.')).toContain('PRICE_UPLIFT_EXCESS');
  });
});

describe('renewal date parsing rejects impossible calendar dates', () => {
  it('throws on 2026-02-31 instead of silently rolling over to March 3', () => {
    expect(() => parseUtcDate('2026-02-31')).toThrow(/Invalid ISO date/);
  });

  it('still parses valid dates and full ISO timestamps', () => {
    expect(parseUtcDate('2028-02-29').toISOString()).toBe('2028-02-29T00:00:00.000Z');
    expect(parseUtcDate('2026-11-27T15:30:00Z').toISOString()).toBe('2026-11-27T00:00:00.000Z');
  });
});

describe('Forge Custom UI resolver accepts the runtime invocation envelope', () => {
  it('routes { call: { functionKey, payload } } to the requested action', async () => {
    const out = (await handler({
      call: {
        functionKey: 'scoreClauseRisk',
        payload: { vendorName: 'EnvelopeTest', contractText: 'Uncapped liability. Net-45. DPA and SOC 2.' }
      },
      context: { extension: { issue: { key: 'PROC-412' } } }
    } as never)) as { vendorName?: string; riskTier?: string; forecast?: unknown };
    expect(out.forecast).toBeUndefined();
    expect(out.vendorName).toBe('EnvelopeTest');
    expect(out.riskTier).toBe('MODERATE');
  });

  it('rejects an unknown functionKey instead of silently returning workbench state', async () => {
    await expect(handler({ call: { functionKey: 'deleteEverything', payload: {} } } as never)).rejects.toThrow(
      /Unsupported resolver action/
    );
  });
});

describe('Forge MCP action entrypoints tolerate the platform-injected context field', () => {
  const context = { cloudId: 'c1', moduleKey: 'audit_contract_clauses', jira: { issueKey: 'PROC-412' } };

  it('all four tools accept payload.context', async () => {
    await expect(
      mcpAuditContractClauses({ vendorName: 'V', contractText: 'Net-45. DPA and SOC 2.', context })
    ).resolves.toBeTruthy();
    await expect(mcpForecastRenewalExposure({ referenceDateIso: '2026-11-27', context })).resolves.toBeTruthy();
    await expect(mcpBuildCfoApprovalMemo({ vendorId: 'vendor-snowflake', context })).resolves.toBeTruthy();
    await expect(mcpQueryVendorGraph({ context })).resolves.toBeTruthy();
  });

  it('still rejects genuinely unexpected arguments', async () => {
    await expect(mcpQueryVendorGraph({ admin: true })).rejects.toThrow(/Unexpected MCP argument: "admin"/);
  });
});

describe('manifest least privilege', () => {
  const manifest = parseYaml(fs.readFileSync(path.resolve(process.cwd(), 'manifest.yml'), 'utf8')) as {
    permissions?: { scopes?: string[] };
  };

  it('requests no write, Confluence, or profile scopes the code never uses', () => {
    const scopes = manifest.permissions?.scopes ?? [];
    for (const unused of ['write:jira-work', 'read:confluence-content.all', 'read:me']) {
      expect(scopes).not.toContain(unused);
    }
  });
});
