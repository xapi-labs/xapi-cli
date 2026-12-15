/**
 * Tests for top-level action commands
 */

import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as client from '../client.ts';
import * as format from '../format.ts';
import * as config from '../config.ts';
import { actionList, actionSearch, actionCategories, actionServices, actionGet, actionBatchGet, actionCall } from '../commands/action.ts';

const mockActions = [
  { id: 'twitter.tweet_detail', source: 'capability', version: '1', status: 'stable', displayName: 'twitter.tweet_detail', meta: { title: 'Get Tweet Detail', category: 'Social', cost: 10 } },
  { id: 'serper.search', source: 'api', uuid: 'abc-123', method: 'GET', version: '1', status: 'stable', displayName: 'GET /search', meta: { title: 'Google Search', category: 'Infrastructure', cost: 1 } },
];

const blankStats = { price: '', pricing: '', p50_ms: '', success_30d: '', calls_30d: '' };
const expectedTableRows = [
  { id: 'twitter.tweet_detail', service: 'built-in', method: '', category: 'Social', ...blankStats },
  { id: 'serper.search', service: '', method: 'GET', category: 'Infrastructure', ...blankStats },
];

describe('action commands', () => {
  let outputSpy: ReturnType<typeof spyOn>;
  let errSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    outputSpy = spyOn(format, 'output').mockImplementation(() => {});
    errSpy = spyOn(format, 'err').mockImplementation((() => { throw new Error('err called'); }) as any);
  });

  afterEach(() => {
    outputSpy.mockRestore();
    errSpy.mockRestore();
  });

  describe('actionList', () => {
    it('calls client.actionList without source filter by default', async () => {
      const spy = spyOn(client, 'actionList').mockResolvedValue({ actions: mockActions, pagination: {} });
      await actionList([], {});
      expect(spy).toHaveBeenCalledWith(expect.any(Object), {
        source: undefined, page: undefined, page_size: undefined, category: undefined, service_id: undefined,
      });
      expect(outputSpy).toHaveBeenCalledWith({ actions: mockActions, pagination: {} }, undefined);
      spy.mockRestore();
    });

    it('filters by --source capability', async () => {
      const spy = spyOn(client, 'actionList').mockResolvedValue({ actions: [mockActions[0]], pagination: {} });
      await actionList([], { source: 'capability' });
      expect(spy).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({ source: 'capability' }));
      spy.mockRestore();
    });

    it('filters by --source api', async () => {
      const spy = spyOn(client, 'actionList').mockResolvedValue({ actions: [mockActions[1]], pagination: {} });
      await actionList([], { source: 'api' });
      expect(spy).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({ source: 'api' }));
      spy.mockRestore();
    });

    it('rejects invalid --source value', async () => {
      await expect(actionList([], { source: 'invalid' })).rejects.toThrow('err called');
      expect(errSpy).toHaveBeenCalledWith('invalid --source value: "invalid". Must be "capability" or "api".');
    });

    it('passes pagination and category flags', async () => {
      const spy = spyOn(client, 'actionList').mockResolvedValue({ actions: [], pagination: {} });
      await actionList([], { page: '2', 'page-size': '10', category: 'Social' });
      expect(spy).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
        page: 2, page_size: 10, category: 'Social',
      }));
      spy.mockRestore();
    });

    it('rejects invalid pagination before making an API call', async () => {
      const spy = spyOn(client, 'actionList');
      await expect(actionList([], { page: '2oops' })).rejects.toThrow('err called');
      expect(spy).not.toHaveBeenCalled();
      expect(errSpy).toHaveBeenCalledWith('--page must be a positive integer');
      spy.mockRestore();
    });

    it('renders table format with service, price and 30-day columns', async () => {
      const spy = spyOn(client, 'actionList').mockResolvedValue({ actions: mockActions, pagination: {} });
      await actionList([], { format: 'table' });
      expect(outputSpy).toHaveBeenCalledWith(
        expectedTableRows,
        'table',
      );
      spy.mockRestore();
    });

    it('renders table format from XAPI_OUTPUT env', async () => {
      const previous = process.env.XAPI_OUTPUT;
      process.env.XAPI_OUTPUT = 'table';
      const spy = spyOn(client, 'actionList').mockResolvedValue({ actions: mockActions, pagination: {} });

      try {
        await actionList([], {});
        expect(outputSpy).toHaveBeenCalledWith(
          expectedTableRows,
          'table',
        );
      } finally {
        if (previous === undefined) delete process.env.XAPI_OUTPUT;
        else process.env.XAPI_OUTPUT = previous;
        spy.mockRestore();
      }
    });

    it('shows service name, list price and 30-day service stats in search tables', async () => {
      const spy = spyOn(client, 'actionSearch').mockResolvedValue({
        results: [{
          id: 'opentwitter.open_twitter__user__info', source: 'api', method: 'POST',
          service: { id: 's1', name: 'OpenTwitter', host: 'opentwitter' },
          meta: { category: 'Social', pricing: { billing_type: 'PER_CALL', comparable: true, listed_price: 0.00008 } },
          stats: { scope: 'service', window_days: 30, calls: 124965, success_rate: 0.9167, upstream_success_rate: 0.9734, p50_ms: 366, p95_ms: 1411, latency_refreshed_at: null },
        }],
        query: 'twitter',
        pagination: {},
      });
      await actionSearch(['twitter'], { format: 'table' });
      expect(outputSpy).toHaveBeenCalledWith([{
        id: 'opentwitter.open_twitter__user__info', service: 'OpenTwitter', method: 'POST', category: 'Social',
        price: 0.00008, pricing: 'PER_CALL', p50_ms: 366, success_30d: '97.3%', calls_30d: 124965,
      }], 'table');
      spy.mockRestore();
    });

    it('calls err on failure', async () => {
      const spy = spyOn(client, 'actionList').mockRejectedValue(new Error('timeout'));
      await expect(actionList([], {})).rejects.toThrow('err called');
      expect(errSpy).toHaveBeenCalledWith('list failed', 'timeout');
      spy.mockRestore();
    });
  });

  describe('actionSearch', () => {
    it('searches without source filter by default', async () => {
      const spy = spyOn(client, 'actionSearch').mockResolvedValue({ results: mockActions, query: 'twitter', pagination: {} });
      await actionSearch(['twitter'], {});
      expect(spy).toHaveBeenCalledWith('twitter', expect.any(Object), expect.objectContaining({ source: undefined }));
      spy.mockRestore();
    });

    it('filters by --source capability', async () => {
      const spy = spyOn(client, 'actionSearch').mockResolvedValue({ results: [mockActions[0]], query: 'twitter', pagination: {} });
      await actionSearch(['twitter'], { source: 'capability' });
      expect(spy).toHaveBeenCalledWith('twitter', expect.any(Object), expect.objectContaining({ source: 'capability' }));
      spy.mockRestore();
    });

    it('filters by --source api', async () => {
      const spy = spyOn(client, 'actionSearch').mockResolvedValue({ results: [mockActions[1]], query: 'search', pagination: {} });
      await actionSearch(['search'], { source: 'api' });
      expect(spy).toHaveBeenCalledWith('search', expect.any(Object), expect.objectContaining({ source: 'api' }));
      spy.mockRestore();
    });

    it('passes category, page, and page-size', async () => {
      const spy = spyOn(client, 'actionSearch').mockResolvedValue({ results: [], query: 'x', pagination: {} });
      await actionSearch(['x'], { category: 'Social', page: '2', 'page-size': '5' });
      expect(spy).toHaveBeenCalledWith('x', expect.any(Object), expect.objectContaining({ category: 'Social', page: 2, page_size: 5 }));
      spy.mockRestore();
    });

    it('passes --include-all-versions to the backend search', async () => {
      const spy = spyOn(client, 'actionSearch').mockResolvedValue({ results: [], query: 'x', pagination: {} });
      await actionSearch(['x'], { 'include-all-versions': 'true' });
      expect(spy).toHaveBeenCalledWith(
        'x',
        expect.any(Object),
        expect.objectContaining({ include_all_versions: true }),
      );
      spy.mockRestore();
    });

    it('passes a supported --sort value and verifies the backend applied it', async () => {
      const spy = spyOn(client, 'actionSearch').mockResolvedValue({
        results: [],
        query: 'x',
        sort: 'price',
        ranking_version: 1,
        pagination: {},
      });
      await actionSearch(['x'], { sort: 'price' });
      expect(spy).toHaveBeenCalledWith(
        'x',
        expect.any(Object),
        expect.objectContaining({ sort: 'price' }),
      );
      spy.mockRestore();
    });

    it('rejects a bare or unknown --sort before making an API call', async () => {
      const spy = spyOn(client, 'actionSearch');
      await expect(actionSearch(['x'], { sort: 'true' })).rejects.toThrow('err called');
      await expect(actionSearch(['x'], { sort: 'cheap' })).rejects.toThrow('err called');
      expect(spy).not.toHaveBeenCalled();
      expect(errSpy).toHaveBeenCalledWith(
        'invalid --sort value: "cheap". Must be default, relevance, or price.',
      );
      spy.mockRestore();
    });

    it('does not silently accept --sort against an older backend', async () => {
      const spy = spyOn(client, 'actionSearch').mockResolvedValue({
        results: [],
        query: 'x',
        pagination: {},
      });
      await expect(actionSearch(['x'], { sort: 'relevance' })).rejects.toThrow('err called');
      expect(errSpy).toHaveBeenCalledWith(
        'search failed',
        expect.stringContaining('does not support search sorting'),
      );
      spy.mockRestore();
    });

    it('renders only comparable listed prices in table output', async () => {
      const results = [
        {
          ...mockActions[1],
          meta: {
            ...mockActions[1].meta,
            pricing: {
              billing_type: 'PER_CALL',
              currency: 'USD',
              comparable: true,
              listed_price: 0.01,
              unit: 'call',
            },
          },
        },
        {
          ...mockActions[0],
          meta: { ...mockActions[0].meta, pricing: { billing_type: 'UNKNOWN', currency: 'USD', comparable: false } },
        },
      ];
      const spy = spyOn(client, 'actionSearch').mockResolvedValue({ results, query: 'x', pagination: {} });
      await actionSearch(['x'], { format: 'table' });
      expect(outputSpy).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ id: mockActions[1].id, price: 0.01, pricing: 'PER_CALL' }),
          expect.objectContaining({ id: mockActions[0].id, price: '', pricing: 'UNKNOWN' }),
        ]),
        'table',
      );
      spy.mockRestore();
    });

    it('calls err when no query provided', async () => {
      await expect(actionSearch([], {})).rejects.toThrow('err called');
      expect(errSpy).toHaveBeenCalledWith('usage: xapi-to search <query>');
    });

    it('calls err on failure', async () => {
      const spy = spyOn(client, 'actionSearch').mockRejectedValue(new Error('fail'));
      await expect(actionSearch(['q'], {})).rejects.toThrow('err called');
      expect(errSpy).toHaveBeenCalledWith('search failed', 'fail');
      spy.mockRestore();
    });
  });

  describe('actionCategories', () => {
    it('fetches all categories by default', async () => {
      const spy = spyOn(client, 'actionCategories').mockResolvedValue({ categories: ['Social', 'Crypto'], total: 2 });
      await actionCategories([], {});
      expect(spy).toHaveBeenCalledWith(expect.any(Object), { source: undefined });
      expect(outputSpy).toHaveBeenCalled();
      spy.mockRestore();
    });

    it('filters by --source capability', async () => {
      const spy = spyOn(client, 'actionCategories').mockResolvedValue({ categories: ['Social'], total: 1 });
      await actionCategories([], { source: 'capability' });
      expect(spy).toHaveBeenCalledWith(expect.any(Object), { source: 'capability' });
      spy.mockRestore();
    });

    it('renders table format', async () => {
      const spy = spyOn(client, 'actionCategories').mockResolvedValue({ categories: ['Social', 'Crypto'], total: 2 });
      await actionCategories([], { format: 'table' });
      expect(outputSpy).toHaveBeenCalledWith([{ category: 'Social' }, { category: 'Crypto' }], 'table');
      spy.mockRestore();
    });

    it('renders table format from XAPI_OUTPUT env', async () => {
      const previous = process.env.XAPI_OUTPUT;
      process.env.XAPI_OUTPUT = 'table';
      const spy = spyOn(client, 'actionCategories').mockResolvedValue({ categories: ['Social', 'Crypto'], total: 2 });

      try {
        await actionCategories([], {});
        expect(outputSpy).toHaveBeenCalledWith([{ category: 'Social' }, { category: 'Crypto' }], 'table');
      } finally {
        if (previous === undefined) delete process.env.XAPI_OUTPUT;
        else process.env.XAPI_OUTPUT = previous;
        spy.mockRestore();
      }
    });
  });

  describe('actionServices', () => {
    const mockServices = [
      { id: 'capability', name: 'Built-in Capabilities', category: null, source: 'capability', endpointCount: 19, status: 'ACTIVE' },
      { id: 'uuid-1', name: 'Twitter API', category: 'Social', source: 'api', endpointCount: 26, status: 'ACTIVE' },
    ];

    it('fetches services', async () => {
      const spy = spyOn(client, 'actionServices').mockResolvedValue({ services: mockServices, pagination: {} });
      await actionServices([], {});
      expect(spy).toHaveBeenCalledTimes(1);
      expect(outputSpy).toHaveBeenCalled();
      spy.mockRestore();
    });

    it('renders table format', async () => {
      const spy = spyOn(client, 'actionServices').mockResolvedValue({ services: mockServices, pagination: {} });
      await actionServices([], { format: 'table' });
      expect(outputSpy).toHaveBeenCalledWith(
        mockServices.map(s => ({ id: s.id, name: s.name, category: s.category ?? '', source: s.source, endpoints: s.endpointCount, status: s.status })),
        'table',
      );
      spy.mockRestore();
    });
  });

  describe('actionGet', () => {
    it('unwraps single-element array response', async () => {
      const spy = spyOn(client, 'actionGet').mockResolvedValue([mockActions[0]] as any);
      await actionGet(['twitter.tweet_detail'], {});
      expect(spy).toHaveBeenCalledWith('twitter.tweet_detail', expect.any(Object));
      expect(outputSpy).toHaveBeenCalledWith(mockActions[0], undefined);
      spy.mockRestore();
    });

    it('returns full array when multiple endpoints', async () => {
      const multiEndpoints = [
        { ...mockActions[1], method: 'GET', displayName: 'GET /2/tweets' },
        { ...mockActions[1], method: 'POST', displayName: 'POST /2/tweets' },
      ];
      const spy = spyOn(client, 'actionGet').mockResolvedValue(multiEndpoints as any);
      await actionGet(['x-official.2_tweets'], {});
      expect(outputSpy).toHaveBeenCalledWith(multiEndpoints, undefined);
      spy.mockRestore();
    });

    it('filters by --method flag', async () => {
      const multiEndpoints = [
        { ...mockActions[1], method: 'GET', displayName: 'GET /2/tweets' },
        { ...mockActions[1], method: 'POST', displayName: 'POST /2/tweets' },
      ];
      const spy = spyOn(client, 'actionGet').mockResolvedValue(multiEndpoints as any);
      await actionGet(['x-official.2_tweets'], { method: 'POST' });
      expect(outputSpy).toHaveBeenCalledWith(multiEndpoints[1], undefined);
      spy.mockRestore();
    });

    it('calls err when --method filter finds no match', async () => {
      const spy = spyOn(client, 'actionGet').mockResolvedValue([mockActions[0]] as any);
      await expect(actionGet(['twitter.tweet_detail'], { method: 'DELETE' })).rejects.toThrow('err called');
      expect(errSpy).toHaveBeenCalledWith('no endpoint found for method "DELETE" in action "twitter.tweet_detail"');
      spy.mockRestore();
    });

    it('calls err when no id provided', async () => {
      await expect(actionGet([], {})).rejects.toThrow('err called');
    });

    it('rejects a bare --method before making an API call', async () => {
      const spy = spyOn(client, 'actionGet');
      await expect(actionGet(['test'], { method: 'true' })).rejects.toThrow('err called');
      expect(spy).not.toHaveBeenCalled();
      expect(errSpy).toHaveBeenCalledWith('--method requires an HTTP method, e.g. --method POST');
      spy.mockRestore();
    });

    it('outputs code snippet when --code flag is set', async () => {
      const mockSchema = {
        ...mockActions[0],
        input: {
          type: 'object',
          required: ['tweet_id'],
          properties: {
            tweet_id: { type: 'string' },
            with_community: { type: 'boolean', default: true },
          },
        },
      };
      const spy = spyOn(client, 'actionGet').mockResolvedValue([mockSchema] as any);
      const consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
      await actionGet(['twitter.tweet_detail'], { code: 'curl', format: 'pretty' });
      expect(consoleSpy).toHaveBeenCalled();
      const output = consoleSpy.mock.calls[0][0] as string;
      expect(output).toContain('curl -X POST');
      expect(output).toContain('twitter.tweet_detail');
      expect(output).toContain('XAPI-Key');
      spy.mockRestore();
      consoleSpy.mockRestore();
    });

    it('outputs JSON-wrapped code when --code with default format', async () => {
      const mockSchema = {
        ...mockActions[0],
        input: { type: 'object', properties: { tweet_id: { type: 'string' } } },
      };
      const spy = spyOn(client, 'actionGet').mockResolvedValue([mockSchema] as any);
      await actionGet(['twitter.tweet_detail'], { code: 'py' });
      expect(outputSpy).toHaveBeenCalledWith(
        expect.objectContaining({ language: 'python', library: 'requests', code: expect.any(String) }),
        'json',
      );
      spy.mockRestore();
    });

    it('calls err when --code has no value (bare flag) without making API call', async () => {
      const spy = spyOn(client, 'actionGet');
      await expect(actionGet(['twitter.tweet_detail'], { code: 'true' })).rejects.toThrow('err called');
      expect(errSpy).toHaveBeenCalledTimes(1);
      expect(errSpy).toHaveBeenCalledWith(
        '--code requires a target language, e.g. --code curl, --code py, --code js',
      );
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    });

    it('includes top-level method and excludes input.method in --code for API actions', async () => {
      const mockSchema = {
        ...mockActions[1],
        method: 'POST',
        input: {
          type: 'object',
          properties: {
            method: { type: 'string', enum: ['POST'], description: 'HTTP method (fixed: POST)' },
            body: { type: 'object', properties: { text: { type: 'string' } } },
          },
          required: ['method', 'body'],
        },
      };
      const spy = spyOn(client, 'actionGet').mockResolvedValue([mockSchema] as any);
      const consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
      await actionGet(['x-official.2_tweets'], { code: 'curl', format: 'pretty' });
      const output = consoleSpy.mock.calls[0][0] as string;
      expect(output).toContain('"method": "POST"');
      expect(output).not.toContain('"method": ""');
      spy.mockRestore();
      consoleSpy.mockRestore();
    });

    it('warns to stderr when action has multiple endpoints under --code', async () => {
      const multiActions = [
        { ...mockActions[0], method: 'GET', input: {} },
        { ...mockActions[0], method: 'POST', input: {} },
      ];
      const spy = spyOn(client, 'actionGet').mockResolvedValue(multiActions as any);
      const stderrSpy = spyOn(process.stderr, 'write').mockImplementation(() => true);
      const consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
      await actionGet(['twitter.tweet_detail'], { code: 'curl', format: 'pretty' });
      expect(stderrSpy).toHaveBeenCalledWith(
        expect.stringContaining('Warning: action "twitter.tweet_detail" has 2 endpoints'),
      );
      expect(consoleSpy).toHaveBeenCalled();
      const output = consoleSpy.mock.calls[0][0] as string;
      expect(output).toContain('curl -X POST');
      spy.mockRestore();
      stderrSpy.mockRestore();
      consoleSpy.mockRestore();
    });

    it('throws for unknown --code target without making API call', async () => {
      const spy = spyOn(client, 'actionGet');
      await expect(actionGet(['test'], { code: 'ruby' })).rejects.toThrow('unknown --code target');
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    });
  });

  describe('actionBatchGet', () => {
    it('fetches multiple action schemas in one request', async () => {
      const spy = spyOn(client, 'actionBatch').mockResolvedValue({
        actions: mockActions,
        missing_ids: [],
      });
      await actionBatchGet(['twitter.tweet_detail', 'serper.search'], {});
      expect(spy).toHaveBeenCalledWith(
        ['twitter.tweet_detail', 'serper.search'],
        expect.any(Object),
      );
      expect(outputSpy).toHaveBeenCalledWith({ actions: mockActions, missing_ids: [] }, undefined);
      spy.mockRestore();
    });

    it('requires at least one action ID', async () => {
      await expect(actionBatchGet([], {})).rejects.toThrow('err called');
      expect(errSpy).toHaveBeenCalledWith('usage: xapi-to get-batch <id> [id ...]');
    });
  });

  describe('actionCall', () => {
    let cfgSpy: ReturnType<typeof spyOn>;

    beforeEach(() => {
      cfgSpy = spyOn(config, 'getConfig').mockReturnValue({ actionHost: 'action.xapi.to', apiKey: 'sk-test' });
    });

    afterEach(() => {
      cfgSpy.mockRestore();
    });

    it('calls client.actionCall with id and empty input', async () => {
      const spy = spyOn(client, 'actionCall').mockResolvedValue({ data: 'ok' });
      await actionCall(['twitter.tweet_detail'], {});
      expect(spy).toHaveBeenCalledWith('twitter.tweet_detail', {}, expect.any(Object), undefined);
      spy.mockRestore();
    });

    it('parses --input JSON flag', async () => {
      const spy = spyOn(client, 'actionCall').mockResolvedValue({ data: 'ok' });
      await actionCall(['twitter.tweet_detail'], { input: '{"tweet_id":"123"}' });
      expect(spy).toHaveBeenCalledWith('twitter.tweet_detail', { tweet_id: '123' }, expect.any(Object), undefined);
      spy.mockRestore();
    });

    it('calls err when no id provided', async () => {
      await expect(actionCall([], {})).rejects.toThrow('err called');
    });

    it('calls err on invalid --input JSON', async () => {
      await expect(actionCall(['test'], { input: 'not-json' })).rejects.toThrow('err called');
      expect(errSpy).toHaveBeenCalledWith('--input must be valid JSON');
    });

    it('extracts method from input and passes as separate param', async () => {
      const spy = spyOn(client, 'actionCall').mockResolvedValue({ data: 'ok' });
      await actionCall(['x-official.2_tweets'], { input: '{"method":"POST","body":{"text":"hi"}}' });
      expect(spy).toHaveBeenCalledWith('x-official.2_tweets', { body: { text: 'hi' } }, expect.any(Object), 'POST');
      spy.mockRestore();
    });

    it('--method flag takes priority over method in input', async () => {
      const spy = spyOn(client, 'actionCall').mockResolvedValue({ data: 'ok' });
      await actionCall(['x-official.2_tweets'], { input: '{"method":"GET","body":{"text":"hi"}}', method: 'POST' });
      expect(spy).toHaveBeenCalledWith('x-official.2_tweets', { body: { text: 'hi' } }, expect.any(Object), 'POST');
      spy.mockRestore();
    });

    it('downloads raw responses when --output is provided', async () => {
      const downloadSpy = spyOn(client, 'actionDownload').mockResolvedValue({
        output: '/tmp/speech.mp3',
        bytes: 1234,
        contentType: 'audio/mpeg',
        status: 200,
      });
      const callSpy = spyOn(client, 'actionCall');

      await actionCall(['openrouter.audio_speech'], {
        input: '{"body":{"input":"Hello"}}',
        output: '/tmp/speech.mp3',
      });

      expect(downloadSpy).toHaveBeenCalledWith(
        'openrouter.audio_speech',
        { body: { input: 'Hello' } },
        expect.any(Object),
        '/tmp/speech.mp3',
        undefined,
      );
      expect(callSpy).not.toHaveBeenCalled();
      expect(outputSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          output: '/tmp/speech.mp3',
          bytes: 1234,
          content_type: 'audio/mpeg',
        }),
        undefined,
      );
      downloadSpy.mockRestore();
      callSpy.mockRestore();
    });

    it('forwards SSE responses when --stream is provided', async () => {
      const streamSpy = spyOn(client, 'actionStream').mockResolvedValue();
      const callSpy = spyOn(client, 'actionCall');

      await actionCall(['ai.text.chat.fast'], {
        input: '{"messages":[{"role":"user","content":"Hello"}]}',
        stream: 'true',
      });

      expect(streamSpy).toHaveBeenCalledWith(
        'ai.text.chat.fast',
        { messages: [{ role: 'user', content: 'Hello' }] },
        expect.any(Object),
        undefined,
      );
      expect(callSpy).not.toHaveBeenCalled();
      streamSpy.mockRestore();
      callSpy.mockRestore();
    });

    it('rejects combining --stream with --output or --code', async () => {
      await expect(
        actionCall(['ai.text.chat.fast'], { stream: 'true', output: 'events.txt' }),
      ).rejects.toThrow('err called');
      expect(errSpy).toHaveBeenCalledWith('--stream cannot be combined with --output');

      await expect(
        actionCall(['ai.text.chat.fast'], { stream: 'true', code: 'curl' }),
      ).rejects.toThrow('err called');
      expect(errSpy).toHaveBeenCalledWith('--stream cannot be combined with --code');
    });

    it('rejects a bare --output flag', async () => {
      await expect(
        actionCall(['openrouter.audio_speech'], { output: 'true' }),
      ).rejects.toThrow('err called');
      expect(errSpy).toHaveBeenCalledWith('--output requires a file path');
    });

    it('rejects combining --output with --code', async () => {
      await expect(
        actionCall(['openrouter.audio_speech'], {
          output: 'speech.mp3',
          code: 'curl',
        }),
      ).rejects.toThrow('err called');
      expect(errSpy).toHaveBeenCalledWith(
        '--output cannot be combined with --code',
      );
    });

    it('calls err when apiKey is missing', async () => {
      cfgSpy.mockReturnValue({ actionHost: 'action.xapi.to', apiKey: undefined });
      await expect(actionCall(['test'], {})).rejects.toThrow('err called');
      expect(errSpy).toHaveBeenCalledWith(
        'API key not configured',
        'Run "npx xapi-to register" to create an account, or "npx xapi-to config set apiKey=<key>" to set an existing key.',
      );
    });

    it('outputs code snippet and does not execute when --code flag is set', async () => {
      const callSpy = spyOn(client, 'actionCall');
      const consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
      await actionCall(['twitter.tweet_detail'], { input: '{"tweet_id":"123"}', code: 'py', format: 'pretty' });
      expect(callSpy).not.toHaveBeenCalled();
      const output = consoleSpy.mock.calls[0][0] as string;
      expect(output).toContain('requests.post');
      expect(output).toContain('"tweet_id": "123"');
      callSpy.mockRestore();
      consoleSpy.mockRestore();
    });

    it('--method + --code generates snippet with top-level method', async () => {
      const callSpy = spyOn(client, 'actionCall');
      const consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
      await actionCall(['x-official.2_tweets'], { input: '{"body":{"text":"hi"}}', method: 'POST', code: 'curl', format: 'pretty' });
      expect(callSpy).not.toHaveBeenCalled();
      const output = consoleSpy.mock.calls[0][0] as string;
      expect(output).toContain('"method": "POST"');
      expect(output).toContain('"action_id": "x-official.2_tweets"');
      expect(output).toContain('"text": "hi"');
      callSpy.mockRestore();
      consoleSpy.mockRestore();
    });

    it('does not require apiKey when --code flag is set', async () => {
      cfgSpy.mockReturnValue({ actionHost: 'action.xapi.to', apiKey: undefined });
      const consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
      await actionCall(['test'], { code: 'curl', format: 'pretty' });
      expect(consoleSpy).toHaveBeenCalled();
      expect(errSpy).not.toHaveBeenCalled();
      consoleSpy.mockRestore();
    });

    it('throws for unknown --code target', async () => {
      await expect(actionCall(['test'], { code: 'ruby' })).rejects.toThrow('unknown --code target');
    });

    it('calls err when --code has no value (bare flag)', async () => {
      await expect(actionCall(['test'], { code: 'true' })).rejects.toThrow('err called');
      expect(errSpy).toHaveBeenCalledWith('--code requires a target language, e.g. --code curl, --code py, --code js');
    });
  });

  describe('subcommand --help', () => {
    let consoleSpy: ReturnType<typeof spyOn>;
    let exitSpy: ReturnType<typeof spyOn>;

    beforeEach(() => {
      consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
      exitSpy = spyOn(process, 'exit').mockImplementation(() => { throw new Error('process.exit'); }) as any;
    });

    afterEach(() => {
      consoleSpy.mockRestore();
      exitSpy.mockRestore();
    });

    it('actionList --help prints help and exits', async () => {
      await expect(actionList([], { help: 'true' })).rejects.toThrow('process.exit');
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('xapi-to list'));
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('--source'));
      expect(exitSpy).toHaveBeenCalledWith(0);
    });

    it('actionSearch --help prints help and exits', async () => {
      await expect(actionSearch([], { help: 'true' })).rejects.toThrow('process.exit');
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('xapi-to search'));
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('--category'));
      expect(exitSpy).toHaveBeenCalledWith(0);
    });

    it('actionGet --help prints help and exits', async () => {
      await expect(actionGet([], { help: 'true' })).rejects.toThrow('process.exit');
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('xapi-to get'));
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('CODE TARGETS'));
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('python.httpx'));
      expect(exitSpy).toHaveBeenCalledWith(0);
    });

    it('actionCall --help prints help and exits', async () => {
      await expect(actionCall([], { help: 'true' })).rejects.toThrow('process.exit');
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('xapi-to call'));
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('actualCostUsd'));
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('zero cost does not prove a preview'));
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('--input'));
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('CODE TARGETS'));
      expect(exitSpy).toHaveBeenCalledWith(0);
    });

    it('--help takes priority over missing arguments', async () => {
      // Even without required args, --help should show help instead of error
      await expect(actionGet([], { help: 'true' })).rejects.toThrow('process.exit');
      expect(errSpy).not.toHaveBeenCalled();
      expect(exitSpy).toHaveBeenCalledWith(0);
    });
  });
});

describe('--preview flag on the wire', () => {
  let fetchSpy: ReturnType<typeof spyOn>;
  let cfgSpy: ReturnType<typeof spyOn>;
  let outputSpy: ReturnType<typeof spyOn>;
  let writeSpy: ReturnType<typeof spyOn>;
  let dir: string;
  const requests: Array<{ url: URL; body: any }> = [];

  beforeEach(async () => {
    requests.length = 0;
    dir = await mkdtemp(join(tmpdir(), 'xapi-preview-'));
    cfgSpy = spyOn(config, 'getConfig').mockReturnValue({ actionHost: 'action.xapi.to', apiKey: 'sk-test' });
    outputSpy = spyOn(format, 'output').mockImplementation(() => {});
    writeSpy = spyOn(process.stdout, 'write').mockImplementation(() => true);
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (url: any, init: RequestInit) => {
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ url: new URL(String(url)), body });
      if (String(url).endsWith('/v1/actions/batch')) {
        return new Response(JSON.stringify({ actions: [{ id: 'svc.op', method: 'GET' }], missing_ids: [] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      const contentType = body?.stream ? 'text/event-stream' : 'application/json';
      return new Response(body?.stream ? 'data: {}\n\n' : JSON.stringify({ success: true, data: {} }), {
        status: 200, headers: { 'content-type': contentType },
      });
    }) as any);
  });

  afterEach(async () => {
    fetchSpy.mockRestore(); cfgSpy.mockRestore(); outputSpy.mockRestore(); writeSpy.mockRestore();
    await rm(dir, { recursive: true, force: true });
  });

  it('uses the same explicit boolean values for discovery and execution', async () => {
    for (const preview of ['true', '1', 'yes', 'false', '0', 'no']) {
      requests.length = 0;
      const enabled = ['true', '1', 'yes'].includes(preview);
      await actionList([], { preview });
      await actionCall(['svc.op'], { input: '{}', preview });
      expect(requests[0].url.searchParams.get('include_preview')).toBe(enabled ? 'true' : null);
      expect(requests[1].body.include_preview).toBe(enabled ? true : undefined);
    }
  });

  for (const [name, run] of [
    ['list', (flags: Record<string, string>) => actionList([], flags)],
    ['search', (flags: Record<string, string>) => actionSearch(['x'], flags)],
    ['services', (flags: Record<string, string>) => actionServices([], flags)],
    ['categories', (flags: Record<string, string>) => actionCategories([], flags)],
  ] as const) {
    it(`${name} sends include_preview=true only with --preview`, async () => {
      await run({});
      await run({ preview: 'true' });
      expect(requests[0].url.searchParams.has('include_preview')).toBe(false);
      expect(requests[1].url.searchParams.get('include_preview')).toBe('true');
    });
  }

  for (const [name, run] of [
    ['get', (flags: Record<string, string>) => actionGet(['svc.op'], flags)],
    ['get-batch', (flags: Record<string, string>) => actionBatchGet(['svc.op', 'svc.other'], flags)],
  ] as const) {
    it(`${name} sends include_preview in the batch body only with --preview`, async () => {
      await run({});
      await run({ preview: 'true' });
      expect(requests.map((r) => r.url.pathname)).toEqual(['/v1/actions/batch', '/v1/actions/batch']);
      expect('include_preview' in requests[0].body).toBe(false);
      expect(requests[1].body.include_preview).toBe(true);
      expect(requests[1].url.searchParams.has('include_preview')).toBe(false);
    });
  }

  for (const [mode, flags] of [
    ['json', {}],
    ['stream', { stream: 'true' }],
    ['output', { output: 'out.bin' }],
    ['output-json', { 'output-json': 'out.json' }],
  ] as const) {
    it(`call (${mode}) sends include_preview in the execute body only with --preview`, async () => {
      const withPaths = (suffix: string) => Object.fromEntries(Object.entries(flags)
        .map(([k, v]) => [k, k.startsWith('output') ? join(dir, suffix + v) : v]));
      await actionCall(['svc.op'], { input: '{}', ...withPaths('a-') });
      await actionCall(['svc.op'], { input: '{}', preview: 'true', ...withPaths('b-') });
      expect(requests.map((r) => r.url.pathname)).toEqual(['/v1/actions/execute', '/v1/actions/execute']);
      expect('include_preview' in requests[0].body).toBe(false);
      expect(requests[1].body.include_preview).toBe(true);
    });
  }
});
