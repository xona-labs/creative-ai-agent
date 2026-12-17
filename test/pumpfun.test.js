'use strict';

/**
 * Unit tests for services/pumpfun.js.
 *
 * Pump.fun removed /coins/top-runners and /coins/top-movers (both now 404).
 * These tests pin the replacement board endpoints and the new response shape.
 * No network or npm install is needed: axios and ./grok are stubbed in-process,
 * so this runs with plain `node --test` (or `npm test`).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const pumpfunPath = require.resolve('../services/pumpfun');
const PUMPFUN_API = 'https://frontend-api-v3.pump.fun';
const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';

function coin(symbol, { chain = SOLANA, mcap = 123456.78 } = {}) {
  const lower = symbol.toLowerCase();
  return {
    mint: `${lower}Mint1111111111111111111111111111111111`,
    chain_id: chain,
    name: `${symbol} Name`,
    symbol,
    usd_market_cap: mcap,
    twitter: `https://x.com/${lower}`,
    website: `https://${lower}.example`,
  };
}

// Field names and wrapper shape follow live frontend-api-v3 responses on 2026-12-17.
const TRENDING_BOARD = {
  board: 'trending',
  version: '1',
  as_of_ms: 1,
  ranking_id: 'test',
  coins: [
    coin('EVMCOIN', { chain: 'eip155:8453', mcap: 999999999 }), // must be filtered out
    coin('AAA', { mcap: 123456.78 }),
    coin('BBB', { mcap: 5000000 }),
    coin('CCC', { mcap: 99 }),
  ],
};
const MOVERS_BOARD = {
  board: 'movers',
  version: '1',
  as_of_ms: 1,
  ranking_id: 'test',
  coins: [coin('MOV1'), coin('MOV2'), coin('MOV3')],
};

async function fakeUpstream(url) {
  if (url === `${PUMPFUN_API}/coins/boards/trending`) return { data: TRENDING_BOARD };
  if (url === `${PUMPFUN_API}/coins/boards/movers`) return { data: MOVERS_BOARD };
  if (url.startsWith('https://api.dexscreener.com/')) {
    const mint = url.split('/').pop();
    return {
      data: {
        pairs: [{
          info: { imageUrl: `https://img.example/${mint}.png` },
          priceChange: { m5: 1.2, h1: 3.4, h6: 5.6, h24: 7.8 },
        }],
      },
    };
  }
  throw new Error(`Unexpected upstream URL: ${url}`);
}

// Fresh copy of services/pumpfun.js with axios + ./grok replaced.
function loadPumpfun(getImpl) {
  const calls = { get: [], grok: [] };
  const axiosStub = {
    get: async (url, options) => {
      calls.get.push({ url, options });
      return getImpl(url, options);
    },
  };
  const grokStub = {
    callGrokChat: async () => ({ choices: [{ message: { content: 'A token logo.' } }] }),
    callGrokApi: async (arg) => {
      calls.grok.push(arg);
      const text = JSON.stringify({ summary: 'AI summary', suggestions: ['idea-1', 'idea-2'] });
      return { output: [{ type: 'message', content: [{ type: 'output_text', text }] }] };
    },
    buildTrendingSystemInstruction: () => '',
  };
  const originalLoad = Module._load;
  delete require.cache[pumpfunPath];
  Module._load = function (request, parent) {
    if (request === 'axios') return axiosStub;
    if (request === './grok' && parent && parent.filename === pumpfunPath) return grokStub;
    return originalLoad.apply(this, arguments);
  };
  let mod;
  try {
    mod = require(pumpfunPath);
  } finally {
    Module._load = originalLoad;
    delete require.cache[pumpfunPath];
  }
  return { mod, calls };
}

test('getTrending uses the live trending board and unwraps .coins', async () => {
  const { mod, calls } = loadPumpfun(fakeUpstream);
  const result = await mod.getTrending(2);

  const pumpCalls = calls.get.filter(c => c.url.startsWith(PUMPFUN_API));
  assert.equal(pumpCalls.length, 1);
  assert.equal(pumpCalls[0].url, `${PUMPFUN_API}/coins/boards/trending`);
  assert.equal(pumpCalls[0].options.timeout, 15000);
  assert.ok(!pumpCalls[0].url.includes('top-runners'));

  assert.equal(result.count, 2);
  assert.deepEqual(result.trending_tokens.map(t => t.ticker), ['AAA', 'BBB']);
  assert.equal(result.trending_tokens[0].mc, '$123.46K');
  assert.equal(result.trending_tokens[0].ca, 'aaaMint1111111111111111111111111111111111');
  assert.equal(result.trending_tokens[0]['1hpricechange'], 3.4);
  assert.equal(result.trending_tokens[0].icon, 'https://img.example/aaaMint1111111111111111111111111111111111.png');
  assert.equal(result.trending_tokens[0].icon_description, 'A token logo.');
  assert.equal(result.summary, 'AI summary');
  assert.deepEqual(result.suggestions, ['idea-1', 'idea-2']);
});

test('getMovers uses the live movers board and unwraps .coins', async () => {
  const { mod, calls } = loadPumpfun(fakeUpstream);
  const result = await mod.getMovers(2);

  const pumpCalls = calls.get.filter(c => c.url.startsWith(PUMPFUN_API));
  assert.equal(pumpCalls.length, 1);
  assert.equal(pumpCalls[0].url, `${PUMPFUN_API}/coins/boards/movers`);
  assert.equal(pumpCalls[0].options.timeout, 15000);
  assert.ok(!pumpCalls[0].url.includes('top-movers'));

  assert.equal(result.count, 2);
  assert.deepEqual(result.movers_tokens.map(t => t.ticker), ['MOV1', 'MOV2']);
  assert.ok(!('trending_tokens' in result));
});

test('a bare coin array is still accepted (and still filtered to Solana)', async () => {
  const legacy = [coin('LEG1'), coin('EVM', { chain: 'eip155:1' }), coin('LEG2')];
  const { mod } = loadPumpfun(async (url) =>
    url === `${PUMPFUN_API}/coins/boards/trending` ? { data: legacy } : fakeUpstream(url));

  const result = await mod.getTrending(5);
  assert.equal(result.count, 2);
  assert.deepEqual(result.trending_tokens.map(t => t.ticker), ['LEG1', 'LEG2']);
});

test('a board payload without a coins array fails loudly', async () => {
  const { mod } = loadPumpfun(async () => ({ data: { board: 'trending' } }));
  await assert.rejects(() => mod.getTrending(3), /Invalid PumpFun API response/);
});
