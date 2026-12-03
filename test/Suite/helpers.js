// test/Suite/helpers.js
// Shared deployment helpers and constants for the Hesty test suite.
// All tests target the CURRENT contract API (as of this writing):
//   TokenFactory constructor: (fee, treasury_, minInvAmount_, ctrHestyControl_)  — 4 params
//   TokenFactory.initialize:  (ctrHestyIssuance_)                                — 1 param

const { ethers } = require("hardhat");

// ─── Constants ───────────────────────────────────────────────────────────────

// Default property parameters used across tests
const PROP = {
  amount: 1000,         // total property tokens to sell
  amountNoIncome: 1000, // total no-income (common) property tokens to sell
  listingFee: 1000,     // 10 % listing-fee in basis-points
  tokenPrice: 100,      // 100 payment-token units per property-token
  threshold: 500,       // minimum raise in payment-token units (= 5 tokens)
  name: "Test Property",
  symbol: "PROP",
};

const PLATFORM_FEE_BP = 300;          // 3 % platform fee
const FAR_FUTURE      = 9_999_999_999; // timestamp ~year 2286, always in future
const ONE_DAY         = 86_400;        // seconds

// ─── Full system deployment ───────────────────────────────────────────────────

async function deploySystem() {
  const [
    owner, treasury, propOwner, investor1, investor2,
    kycManager, fundsManager, pauserManager, blacklistManager, random,
  ] = await ethers.getSigners();

  // HestyAccessControl
  const HestyAccessControl = await ethers.getContractFactory("HestyAccessControl");
  const hestyAC = await HestyAccessControl.connect(owner).deploy();
  await hestyAC.waitForDeployment();

  // Payment / reward token (mock EURC)
  const MockERC20 = await ethers.getContractFactory("MockERC20");
  const eurc = await MockERC20.connect(owner).deploy("Euro Circle", "EURC");
  await eurc.waitForDeployment();

  // TokenFactory
  const TokenFactory = await ethers.getContractFactory("TokenFactory");
  const tokenFactory = await TokenFactory.connect(owner).deploy(
    PLATFORM_FEE_BP,   // fee (3 %)
    treasury.address,  // treasury
    1,                 // minInvAmount
    hestyAC.target     // ctrHestyControl
  );
  await tokenFactory.waitForDeployment();

  // HestyAssetIssuance
  const Issuance = await ethers.getContractFactory("HestyAssetIssuance");
  const issuance = await Issuance.connect(owner).deploy(tokenFactory.target);
  await issuance.waitForDeployment();

  // HestyRouter
  const Router = await ethers.getContractFactory("HestyRouter");
  const router = await Router.connect(owner).deploy(tokenFactory.target, hestyAC.target);
  await router.waitForDeployment();

  // ── Role grants ──────────────────────────────────────────────────────────
  const KYC_MANAGER      = await hestyAC.KYC_MANAGER();
  const FUNDS_MANAGER    = await hestyAC.FUNDS_MANAGER();
  const PAUSER_MANAGER   = await hestyAC.PAUSER_MANAGER();
  const BLACKLIST_MANAGER= await hestyAC.BLACKLIST_MANAGER();

  await hestyAC.grantRole(KYC_MANAGER,       kycManager.address);
  await hestyAC.grantRole(FUNDS_MANAGER,     fundsManager.address);
  await hestyAC.grantRole(PAUSER_MANAGER,    pauserManager.address);
  await hestyAC.grantRole(BLACKLIST_MANAGER, blacklistManager.address);

  // ── Initialize TokenFactory & whitelist token ─────────────────────────────
  await tokenFactory.connect(owner).initialize(issuance.target);
  await tokenFactory.connect(owner).addWhitelistedToken(eurc.target);

  return {
    owner, treasury, propOwner, investor1, investor2,
    kycManager, fundsManager, pauserManager, blacklistManager, random,
    hestyAC, eurc, tokenFactory, issuance, router,
  };
}

// ─── Property helpers ─────────────────────────────────────────────────────────

async function kycApprove(ctx, user) {
  try { await ctx.hestyAC.connect(ctx.kycManager).approveKYCOnly(user.address); } catch (_) {}
}

async function createProperty(ctx, overrides = {}) {
  const { tokenFactory, eurc, hestyAC, propOwner } = ctx;
  const p = { ...PROP, ...overrides };
  await tokenFactory.connect(propOwner).createProperty(
    p.amount, p.amountNoIncome, p.listingFee, p.tokenPrice, p.threshold,
    eurc.address, eurc.address, p.name, p.symbol, hestyAC.address
  );
  const propId = Number(await tokenFactory.propertyCounter()) - 1;
  return propId;
}

// Default raise window. Kept short (not FAR_FUTURE) because completeRaise only works once
// the raise is closed (deadline passed or sold out) — see closeRaise().
const DEFAULT_RAISE_WINDOW = 30 * ONE_DAY;

async function approveProperty(ctx, propId, deadline, newAmountNoIncome) {
  if (deadline === undefined) {
    deadline = (await ethers.provider.getBlock("latest")).timestamp + DEFAULT_RAISE_WINDOW;
  }
  if (newAmountNoIncome === undefined) {
    newAmountNoIncome = (await ctx.tokenFactory.property(propId)).amountNoIncome;
  }
  await ctx.tokenFactory.connect(ctx.fundsManager).approveProperty(propId, deadline, newAmountNoIncome);
}

async function fundAndBuy(ctx, investor, propId, tokenAmt) {
  const { eurc, owner, tokenFactory } = ctx;
  await kycApprove(ctx, investor);
  const cost      = tokenAmt * PROP.tokenPrice;
  const fee       = Math.floor(cost * PLATFORM_FEE_BP / 10_000);
  const total     = cost + fee;
  await eurc.connect(owner).mint(investor.address, total * 2); // 2× buffer
  await eurc.connect(investor).approve(tokenFactory.address, ethers.MaxUint256);
  await tokenFactory.connect(investor).buyTokens(
    investor.address, propId, tokenAmt
  );
}

// Moves time past the raise deadline so completeRaise is allowed (no-op if already past).
async function closeRaise(ctx, propId) {
  const { raiseDeadline } = await ctx.tokenFactory.property(propId);
  const now = (await ethers.provider.getBlock("latest")).timestamp;
  if (BigInt(now) <= raiseDeadline) {
    await ethers.provider.send("evm_setNextBlockTimestamp", [Number(raiseDeadline) + 1]);
    await ethers.provider.send("evm_mine", []);
  }
}

// completeRaise is permissionless; called from `random` to show no role is needed.
async function completeRaise(ctx, propId) {
  await closeRaise(ctx, propId);
  await ctx.tokenFactory.connect(ctx.random).completeRaise(propId);
}

async function getPropertyToken(ctx, propId) {
  const prop = await ctx.tokenFactory.property(propId);
  const PT = await ethers.getContractFactory("PropertyToken");
  return PT.attach(prop.asset);
}

// ─── Time helpers ─────────────────────────────────────────────────────────────

async function increaseTime(seconds) {
  await ethers.provider.send("evm_increaseTime", [seconds]);
  await ethers.provider.send("evm_mine", []);
}

async function mineAt(timestamp) {
  await ethers.provider.send("evm_mine", [timestamp]);
}

module.exports = {
  deploySystem,
  kycApprove,
  createProperty,
  approveProperty,
  fundAndBuy,
  closeRaise,
  completeRaise,
  getPropertyToken,
  increaseTime,
  mineAt,
  PROP,
  PLATFORM_FEE_BP,
  FAR_FUTURE,
  ONE_DAY,
};
