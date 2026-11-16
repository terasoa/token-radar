// Lantern Radar's farm book (lantern-1): what a $1,000 ticket earns, and the
// eight steps that earn it.
//
// The economics are a netting, not a promise. For a $1,000 ticket at a 10%
// airdrop share to depositors, the slice is pro-rata on TVL:
//
//   slice   = 10% x implied value x $1,000 / TVL
//   costs   = gas + protocol fees + forgone 4% yield + $5 of friction
//             (bridging, approvals, failed transactions)
//   net     = slice - costs
//   net/h   = net / hands-on hours
//   break-even = the launch value at which the slice exactly pays the costs
//
// The verdict follows the net, and says which net it survived:
//   ROBUST  net > $0 even if the launch comes in at half the implied value
//   FARM    net > $0 at the implied value
//   THIN    net > $0 only at the top of the P10-P90 band
//   SKIP    net <= $0 even at the top of the band
//
// The giants fail this test on purpose: at $1,000 a $2.7B protocol's slice
// is a few dollars against Ethereum gas, while a small protocol on a cheap
// chain pays. The page's weekly rota is built on the same arithmetic: it
// spends a reader's budget and hours on the best net per hands-on hour.
//
// Every step names its action, its cost and its time, and the action follows
// the protocol's own category and chains. The ticket is $1,000 throughout,
// so the steps, the verdict and the rota all talk about the same farm.

import type { SnapshotProtocol } from './model.ts';

/** The ticket every plan and every verdict is costed on, in dollars. */
export const TICKET_USD = 1000;
/** The share of a launch assumed to go to depositors. */
export const AIRDROP_SHARE = 0.1;
/** The yield a ticket forgoes while it sits in a farm, per year. */
export const FORGONE_YIELD = 0.04;
/** Bridging, approvals and failed transactions, per farm. */
export const FRICTION_USD = 5;

/** One farm's netting, in dollars and hours. */
export interface FarmEconomics {
  verdict: string;
  slice: number;
  gas: number;
  fees: number;
  forgone: number;
  costs: number;
  net: number;
  hours: number;
  netPerHour: number;
  breakEven: number;
  holdDays: number;
}

/** How long to hold, from the protocol's age: younger protocols get a longer qualifying window. */
export function holdDaysFor(age: number | null): number {
  if (age === null) return 30;
  if (age < 180) return 60;
  return 30;
}

/** The gas of one transaction on a chain, in dollars. */
export function gasPerTx(chain: string): number {
  const c = chain.toLowerCase();
  if (c === 'ethereum') return 4.0;
  if (c === 'bitcoin') return 3.0;
  if (c === 'solana') return 0.05;
  if (['base', 'arbitrum', 'optimism', 'polygon', 'binance', 'avalanche', 'unichain', 'ink', 'monad', 'hyperliquid l1', 'katana', 'corn', 'arc', 'tempo', 'robinhood chain', 'linea', 'blast', 'scroll', 'zksync era', 'mantle'].includes(c)) return 0.3;
  return 1.0;
}

/** The mechanism a category farms with: its action, its second action, and its fee rate. */
export interface Mechanism {
  action: string;
  second: string;
  feeRate: number;
}

/** The mechanism for a protocol, from its own category alone. */
export function mechanismFor(p: SnapshotProtocol): Mechanism {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) {
    return { action: `Supply $1,000 USDC to ${name} and keep the loan-to-value under 50%`, second: 'borrow $100 USDC against the supply, then repay it the same week', feeRate: 0.001 };
  }
  if (c.includes('dex') || c.includes('leveraged farm')) {
    return { action: `Provide $1,000 of liquidity to ${name}'s largest pool and keep the position in range`, second: 'swap $50 through the pool so the position also records trading volume', feeRate: 0.003 };
  }
  if (c.includes('bridge')) {
    return { action: `Bridge $1,000 USDC through ${name} to its destination chain and use the bridged funds in its app`, second: 'bridge $50 back the other way to record a round trip', feeRate: 0.001 };
  }
  if (c.includes('staking') || c.includes('restak')) {
    return { action: `Stake $1,000 of the chain's staking asset through ${name} and keep the receipt token`, second: 'restake the receipt once, so the position records a second delegation', feeRate: 0.001 };
  }
  if (c.includes('perpetual') || c.includes('derivative')) {
    return { action: `Deposit $1,000 USDC as margin on ${name} and open one small hedged position`, second: 'close the hedge and reopen it once, so the account records two fills', feeRate: 0.003 };
  }
  if (c.includes('prediction')) {
    return { action: `Fund $1,000 and place one market position on ${name} in a market that settles within the month`, second: 'place a second $25 position in a different market', feeRate: 0.003 };
  }
  if (c.includes('curator') || c.includes('allocator') || c.includes('onchain capital')) {
    return { action: `Deposit $1,000 into a ${name} vault and keep the vault shares for the whole hold`, second: 'deposit a further $50 into a second vault of the same curator', feeRate: 0.001 };
  }
  if (c.includes('stable')) {
    return { action: `Mint or deposit $1,000 of the stable asset through ${name} and hold it`, second: 'swap $50 of the stable asset and swap it back to record usage', feeRate: 0.001 };
  }
  if (c.includes('rwa')) {
    return { action: `Mint $1,000 of ${name}'s yield-bearing asset and hold it for the whole hold`, second: 'claim or compound the yield once mid-hold', feeRate: 0.001 };
  }
  if (c.includes('insurance')) {
    return { action: `Buy $1,000 of cover from ${name} and keep the policy for the whole hold`, second: 'file a test claim check on the policy page, without claiming', feeRate: 0.001 };
  }
  if (c.includes('basis')) {
    return { action: `Deposit $1,000 into ${name}'s delta-neutral vault and keep the position open`, second: 'top the vault up by $50 once mid-hold', feeRate: 0.001 };
  }
  if (c.includes('yield')) {
    return { action: `Deposit $1,000 into ${name}'s highest-yield strategy and keep it compounding`, second: 'harvest and re-deposit the yield once mid-hold', feeRate: 0.003 };
  }
  if (c.includes('index')) {
    return { action: `Buy $1,000 of ${name}'s index and hold it for the whole hold`, second: 'rebalance the index holding once, even by $50', feeRate: 0.003 };
  }
  if (c.includes('chain')) {
    return { action: `Bridge $1,000 USDC to the chain through its own bridge and use it in one native app`, second: 'make one $50 swap on the chain so the wallet records native activity', feeRate: 0.001 };
  }
  return { action: `Deposit $1,000 of USDC into ${name} and keep the position open for the whole hold`, second: 'make one $50 deposit or swap so the wallet records a second action', feeRate: 0.001 };
}

/** The first chain a protocol names, or a neutral phrase. */
function chainOf(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}

/** Net one farm at a ticket, with the band's top as the THIN test. */
export function farmEconomics(p: SnapshotProtocol, implied: number, bandHi: number, age: number | null, ticket: number = TICKET_USD, share: number = AIRDROP_SHARE): FarmEconomics {
  const chain = chainOf(p);
  const gasTx = gasPerTx(chain);
  // 3 setup transactions, 1 a week of upkeep, 2 to exit.
  const holdDays = holdDaysFor(age);
  const upkeepWeeks = Math.max(1, Math.round(holdDays / 7));
  const gas = gasTx * (3 + upkeepWeeks + 2);
  const fees = mechanismFor(p).feeRate * ticket;
  const forgone = FORGONE_YIELD * ticket * (holdDays / 365);
  const costs = gas + fees + forgone + FRICTION_USD;
  const slice = share * implied * (ticket / p.tvl_usd);
  const net = slice - costs;
  const hours = (5 + 15 + 10 + upkeepWeeks * 10 + 10 + 15) / 60;
  const netPerHour = net / hours;
  const breakEven = (costs * p.tvl_usd) / (share * ticket);
  const netHalf = share * (implied * 0.5) * (ticket / p.tvl_usd) - costs;
  const netTop = share * (implied * bandHi) * (ticket / p.tvl_usd) - costs;
  const verdict = netHalf > 0 ? 'ROBUST' : net > 0 ? 'FARM' : netTop > 0 ? 'THIN' : 'SKIP';
  const round2 = (n: number): number => Math.round(n * 100) / 100;
  return {
    verdict,
    slice: round2(slice),
    gas: round2(gas),
    fees: round2(fees),
    forgone: round2(forgone),
    costs: round2(costs),
    net: round2(net),
    hours: round2(hours),
    netPerHour: round2(netPerHour),
    breakEven: Math.round(breakEven),
    holdDays,
  };
}

/** A step as one string: its action, then its cost and time, within the gate's 20..600 characters. */
function stepText(text: string, cost: string, time: string): string {
  let s = `${text} Cost: ${cost}. Time: ${time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Hold the position and check the protocol's own page.`;
  return s;
}

/** A protocol's farm plan: eight steps, each an action with a cost and a time. */
export function farmSteps(p: SnapshotProtocol, age: number | null, holdDays: number): string[] {
  const chain = chainOf(p);
  const mech = mechanismFor(p);
  const gas = gasPerTx(chain);
  const gasStr = gas >= 1 ? `$${gas.toFixed(0)}` : `$${gas.toFixed(2)}`;
  const upkeepWeeks = Math.max(1, Math.round(holdDays / 7));
  const forgone = (FORGONE_YIELD * TICKET_USD * (holdDays / 365)).toFixed(2);
  const fees = (mech.feeRate * TICKET_USD).toFixed(2);
  const onEthereum = chain.toLowerCase() === 'ethereum';
  const move = onEthereum
    ? `Send $1,000 USDC from an exchange to the fresh wallet on Ethereum`
    : `Bridge $1,000 USDC to ${chain} from Ethereum and keep the bridge receipt`;
  const moveCost = onEthereum ? 'about $5 of exchange withdrawal fees' : `about $5 of bridge fees plus ${gasStr} of gas`;
  return [
    stepText(
      'Use a fresh wallet that holds only the $1,000 you plan to farm, and keep its seed phrase offline on paper',
      'no fee to create the wallet',
      '5 minutes',
    ),
    stepText(
      `${move} so the farm's funds never mix with your main wallet`,
      moveCost,
      onEthereum ? '10 minutes' : '15 minutes',
    ),
    stepText(
      `${mech.action} on ${chain}`,
      `$1,000 of capital, about ${gasStr} of gas per transaction and $${fees} of protocol fees`,
      '15 minutes to set up',
    ),
    stepText(
      `Make a second, different qualifying action on ${chain}: ${mech.second}`,
      `about ${gasStr} of gas`,
      '10 minutes',
    ),
    stepText(
      `Do one qualifying action each week for ${upkeepWeeks} weeks, such as a deposit, a swap, a vote or a claim`,
      `about ${gasStr} of gas a week`,
      '10 minutes a week',
    ),
    stepText(
      `Hold the position for at least ${holdDays} days so the activity is counted in more than one snapshot`,
      `the $1,000 stays in the position and forgoes about $${forgone} of yield`,
      `${holdDays} days`,
    ),
    stepText(
      `Before you withdraw, open ${p.name}'s own points or rewards page and claim only from the link it publishes`,
      'no fee to check, and never pay to claim',
      '10 minutes',
    ),
    stepText(
      `Withdraw the position, then write the wallet, the dates and every transaction hash in a farm log`,
      `about ${gasStr} of gas to exit`,
      '15 minutes',
    ),
  ];
}
