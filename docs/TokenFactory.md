# Solidity API

## TokenFactory

### ERC1271_MAGIC_VALUE

```solidity
bytes4 ERC1271_MAGIC_VALUE
```

EIP-1271 magic value returned for approved message hashes

### ORDER_TIME_OFFSET

```solidity
uint256 ORDER_TIME_OFFSET
```

Payout order timestamps are set this far ahead. Monerium accepts an order whose
        timestamp is at most 5 minutes old or in the future, so the order can be placed
        with Monerium until ~ORDER_TIME_OFFSET after it is approved.

### RESUBMIT_WINDOW

```solidity
uint256 RESUBMIT_WINDOW
```

After Monerium rejects a payout, for this long Hesty can resubmit it (same IBAN and
        amount) and the developer can withdraw it on-chain instead; only after it can
        Hesty cancel the raise and refund the investors

### PAYOUT_TIMEOUT

```solidity
uint256 PAYOUT_TIMEOUT
```

If Monerium gives no final state (processed / rejected) this long after an order
        is approved, Hesty can cancel the raise and refund the investors

### ctrHestyControl

```solidity
contract IHestyAccessControl ctrHestyControl
```

### ctrHestyIssuance

```solidity
contract IIssuance ctrHestyIssuance
```

### propertyCounter

```solidity
uint256 propertyCounter
```

### minInvAmount

```solidity
uint256 minInvAmount
```

### platformFeeBasisPoints

```solidity
uint256 platformFeeBasisPoints
```

### treasury

```solidity
address treasury
```

### initialized

```solidity
bool initialized
```

### property

```solidity
mapping(uint256 => struct TokenFactory.PropertyInfo) property
```

### platformFee

```solidity
mapping(uint256 => uint256) platformFee
```

### ownersPlatformFee

```solidity
mapping(uint256 => uint256) ownersPlatformFee
```

### propertyOwnerShare

```solidity
mapping(uint256 => uint256) propertyOwnerShare
```

### ownersFeeBasisPoints

```solidity
mapping(uint256 => uint256) ownersFeeBasisPoints
```

### deadProperty

```solidity
mapping(uint256 => bool) deadProperty
```

### tokensWhitelist

```solidity
mapping(address => bool) tokensWhitelist
```

### userInvested

```solidity
mapping(address => mapping(uint256 => uint256)) userInvested
```

### feeChargedToUser

```solidity
mapping(address => mapping(uint256 => uint256)) feeChargedToUser
```

### rightForTokens

```solidity
mapping(address => mapping(uint256 => uint256)) rightForTokens
```

### rightForTokensNoIncome

```solidity
mapping(address => mapping(uint256 => uint256)) rightForTokensNoIncome
```

### delivered

```solidity
mapping(uint256 => uint256) delivered
```

### fundsRaised

```solidity
mapping(uint256 => uint256) fundsRaised
```

### PayoutOrder

```solidity
struct PayoutOrder {
  uint256 amount;
  uint256 timestamp;
  bytes32 hash;
  bool settled;
  bool resubmitted;
  uint256 rejectedAt;
}
```

### ownerIban

```solidity
mapping(uint256 => string) ownerIban
```

### payoutOrders

```solidity
mapping(uint256 => struct TokenFactory.PayoutOrder) payoutOrders
```

### approvedHashes

```solidity
mapping(bytes32 => bool) approvedHashes
```

### moneriumTokens

```solidity
mapping(address => bool) moneriumTokens
```

### totalHeld

```solidity
mapping(address => uint256) totalHeld
```

### liveOrderOf

```solidity
mapping(address => uint256) liveOrderOf
```

### payoutQueue

```solidity
mapping(address => uint256[]) payoutQueue
```

### payoutQueueHead

```solidity
mapping(address => uint256) payoutQueueHead
```

### refundPool

```solidity
mapping(uint256 => uint256) refundPool
```

### refundTokens

```solidity
mapping(uint256 => uint256) refundTokens
```

### InitializeFactory

```solidity
event InitializeFactory(address ctrHestyIssuance_)
```

### CreateProperty

```solidity
event CreateProperty(uint256 id)
```

### NewIssuanceContract

```solidity
event NewIssuanceContract(address newIssuanceCtr)
```

### NewTreasury

```solidity
event NewTreasury(address newTreasury)
```

### NewPropertyOwnerAddrReceiver

```solidity
event NewPropertyOwnerAddrReceiver(uint256 propertyId, address newAddress)
```

### NewInvestment

```solidity
event NewInvestment(uint256 propertyId, address investor, uint256 amount, uint256 amountSpent, uint256 date)
```

### RevenuePayment

```solidity
event RevenuePayment(uint256 propertyId, uint256 amount)
```

### CancelProperty

```solidity
event CancelProperty(uint256 propertyId)
```

### NewPlatformFee

```solidity
event NewPlatformFee(uint256 newFee)
```

### NewPropertyDeadline

```solidity
event NewPropertyDeadline(uint256 propertyId, uint256 newDeadline)
```

### NewOwnersFee

```solidity
event NewOwnersFee(uint256 id, uint256 newFee)
```

### NewMinInvestmentAmount

```solidity
event NewMinInvestmentAmount(uint256 minInvestmentAmount)
```

### ClaimProfits

```solidity
event ClaimProfits(address user, uint256 propertyId)
```

### CompleteRaise

```solidity
event CompleteRaise(uint256 propertyId)
```

### RecoverFunds

```solidity
event RecoverFunds(address user, uint256 propertyId)
```

### ApproveProperty

```solidity
event ApproveProperty(uint256 propertyId, uint256 newDeadline)
```

### NoIncomeSupplyUpdated

```solidity
event NoIncomeSupplyUpdated(uint256 propertyId, address oldAsset, address newAsset, uint256 newAmountNoIncome)
```

### GetInvestmentTokens

```solidity
event GetInvestmentTokens(address user, uint256 propertyId)
```

### AddWhitelistToken

```solidity
event AddWhitelistToken(address token)
```

### NewOwnerIban

```solidity
event NewOwnerIban(uint256 propertyId, string iban)
```

### MoneriumTokenSet

```solidity
event MoneriumTokenSet(address token, bool enabled)
```

### MoneriumLinkMessageApproved

```solidity
event MoneriumLinkMessageApproved(bytes32 hash)
```

### PayoutOrderQueued

```solidity
event PayoutOrderQueued(uint256 propertyId, uint256 amount)
```

### PayoutOrderIssued

```solidity
event PayoutOrderIssued(uint256 propertyId, bytes32 hash, uint256 amount, string message)
```

### PayoutRejected

```solidity
event PayoutRejected(uint256 propertyId, bytes32 hash)
```

### PayoutSettled

```solidity
event PayoutSettled(uint256 propertyId, bytes32 hash, uint256 amount)
```

### PayoutCancelled

```solidity
event PayoutCancelled(uint256 propertyId, uint256 refundPool)
```

### PayoutClaimedOnChain

```solidity
event PayoutClaimedOnChain(uint256 propertyId, address to, uint256 amount)
```

### Refund

```solidity
event Refund(address user, uint256 propertyId, uint256 tokens, uint256 amount)
```

### RemoveWhitelistToken

```solidity
event RemoveWhitelistToken(address token)
```

### PropertyInfo

```solidity
struct PropertyInfo {
  uint256 price;
  uint256 amountToSell;
  uint256 threshold;
  uint256 raised;
  uint256 raiseDeadline;
  bool isCompleted;
  bool approved;
  bool extended;
  address owner;
  address ownerExchAddr;
  contract IERC20 paymentToken;
  address asset;
  contract IERC20 revenueToken;
  address assetNoIncome;
  uint256 amountNoIncome;
  string name;
  string symbol;
}
```

### constructor

```solidity
constructor(uint256 fee, address treasury_, uint256 minInvAmount_, address ctrHestyControl_) public
```

_Constructor for Token Factory
        @param  fee Investment fee charged by Hesty (in Basis Points)
        @param  treasury_ The Multi-Signature Address that will receive Hesty fees revenue
        @param  minInvAmount_ Minimum amount a user can invest
        @param  ctrHestyControl_ Contract that manages access to certain functions_

### onlyAdmin

```solidity
modifier onlyAdmin()
```

_Checks that `msg.sender` is an Admin_

### onlyFundsManager

```solidity
modifier onlyFundsManager()
```

_Checks that `msg.sender` is an Admin_

### onlyWhenInitialized

```solidity
modifier onlyWhenInitialized()
```

_Checks that contract is initialized_

### whenNotBlackListed

```solidity
modifier whenNotBlackListed()
```

_Checks that `msg.sender` is not blacklisted_

### whenKYCApproved

```solidity
modifier whenKYCApproved(address user)
```

_Checks that `msg.sender` has is KYC approved_

### whenNotAllPaused

```solidity
modifier whenNotAllPaused()
```

_Checks that contracts are not paused_

### initialize

```solidity
function initialize(address ctrHestyIssuance_) external
```

_Initialized Token Factory Contract
        @dev    It emits a `InitializeFactory` event._

### createProperty

```solidity
function createProperty(uint256 amount, uint256 amountNoIncome, uint256 listingTokenFee, uint256 tokenPrice, uint256 threshold, address paymentToken, address revenueToken, string name, string symbol) external returns (uint256)
```

_Issues a new property token
        @dev    It emits a `CreateProperty` event.
        @param  amount The amount of income tokens to issue (whole tokens)
        @param  amountNoIncome The amount of no-income ("Common") tokens to issue (whole tokens)
        @param  listingTokenFee Owners fee charged by Hesty on the raise (in Basis Points)
        @param  tokenPrice Token Price
        @param  threshold Amount to reach in order to proceed to production
        @param  paymentToken Token that will be charged on every investment made
        @param  revenueToken Token in which revenue is distributed to holders
        @param  name Property token name
        @param  symbol Property token symbol
        @return Property id_

### buyTokens

```solidity
function buyTokens(address onBehalfOf, uint256 id, uint256 amount) external
```

_Function to buy property tokens
        @dev    It emits a `NewInvestment` event.
        @dev    Transfers the investment cost plus platform fee into this contract (escrow)
        @param  onBehalfOf User credited with the tokens
        @param  id Property id
        @param  amount Amount of tokens that user wants to buy_

### distributeRevenue

```solidity
function distributeRevenue(uint256 id, uint256 amount) external
```

### getInvestmentTokens

```solidity
function getInvestmentTokens(address user, uint256 id) external
```

### claimInvestmentReturns

```solidity
function claimInvestmentReturns(address user, uint256 id) external
```

### recoverFundsInvested

```solidity
function recoverFundsInvested(address user, uint256 id) external
```

### thresholdMet

```solidity
function thresholdMet(uint256 id) public view returns (bool)
```

_Checks if the funds actually held in escrow for property `id` reach its threshold
        @param  id Property Id
        @return If the minimum raise was reached with real (on-chain) funds_

### getPropertyInfo

```solidity
function getPropertyInfo(uint256 id) external view returns (address, address)
```

_Returns Property representative token
        @param id Property Id
        @return Property Token_

### adminBuyTokens

```solidity
function adminBuyTokens(uint256 id, address buyer, uint256 amount) external
```

===================================================
       OWNER STATE MODIFIABLE FUNTIONS
   ======================================================*

### completeRaise

```solidity
function completeRaise(uint256 id) external
```

_Function to complete the property Raise and release escrowed funds.
                Permissionless: anyone can call it, but it only succeeds when the escrow
                rules hold, so no party (Hesty included) decides when funds are released:
                  - the raise is approved, not cancelled and not completed yet
                  - funds actually received reach the threshold (see `fundsRaised`)
                  - the raise is closed: deadline passed, or every token is sold
        @dev    It emits a `CompleteRaise` event.
        @dev    Send funds to property owner exchange address and fees to
                platform multisig
        @param  id Property Id_

### confirmPayoutProcessed

```solidity
function confirmPayoutProcessed(uint256 id) external
```

_Records that Monerium executed the payout order (final state `processed`, from
                Monerium's order.updated webhook). Only possible if this contract's balance is
                short of what it owes: as only one order per token is live, a shortfall can only
                be its burn. Any shortfall is accepted, not only a full `amount` one, so EURe sent
                to this contract directly (which raises the balance) can't hide the burn and
                block the order: a donation would have to be at least `amount` to hide it, and
                it would then cover the order itself.
                Closes the order and only now releases the raise: platform and owners fees go to
                the treasury and the sub-cent dust to ownerExchAddr.
                Also accepted for an order recorded as rejected (corrects a wrong report), still
                only if its burn is detected.
        @param  id Property Id_

### confirmPayoutRejected

```solidity
function confirmPayoutRejected(uint256 id) external
```

_Records that Monerium rejected the payout order (final state `rejected`, from
                Monerium's order.updated webhook) and revokes its approval. The order keeps the
                token's live slot, so EURe Monerium burned before rejecting and mints back is
                still attributed to this property. Opens RESUBMIT_WINDOW for Hesty to resubmit
                it (resubmitPayout); after it, Hesty can cancel the raise and refund the
                investors (cancelFailedPayout).
        @param  id Property Id_

### resubmitPayout

```solidity
function resubmitPayout(uint256 id) external
```

_Hesty (admin) resubmits a rejected payout, within RESUBMIT_WINDOW of the rejection
                and only once: a new order for the same IBAN (fixed at approval) and the same
                amount, with a new date (Monerium rejects repeated messages). Refused while EURe
                burned for the rejected order hasn't been minted back yet.
        @param  id Property Id_

### claimPayoutOnChain

```solidity
function claimPayoutOnChain(uint256 id) external
```

_The developer (ownerExchAddr) withdraws a rejected payout on-chain instead of
                through Monerium: within RESUBMIT_WINDOW of the rejection, the whole owner share
                is transferred in EURe to ownerExchAddr (fixed since completion) and the fees
                are released to the treasury, as if processed. Refused while EURe burned for the
                rejected order hasn't been minted back yet (it would be paid twice otherwise).
        @param  id Property Id_

### cancelFailedPayout

```solidity
function cancelFailedPayout(uint256 id) external
```

_Cancels a completed raise whose Monerium payout failed, and opens refunds for the
                property token holders (claimRefund). Only Hesty (admin), and only when:
                  - the payout was rejected and RESUBMIT_WINDOW has passed since, without it
                    being resubmitted or withdrawn on-chain by the developer; or
                  - Monerium gave no final state PAYOUT_TIMEOUT after the order was issued;
                and no EURe of it is burned (a burn means it is being paid: confirm it instead).
                Everything investors paid for the raise is still here (fees are only released on
                `processed`). Off-chain allocations (adminBuyTokens) brought no EURe, so the
                caller deposits their share in the same transaction: every income token is then
                refunded the same amount, whoever holds it.
        @param  id Property Id_

### claimRefund

```solidity
function claimRefund(uint256 id, uint256 tokens) external
```

_Refund after cancelFailedPayout: the caller is paid its share of the refund pool
                for its unclaimed token rights plus `tokens` income tokens it returns to this
                contract (whole tokens). No-income ("Common") tokens carry no refund.
                Returning tokens needs this contract to be KYC approved (PropertyToken rule).
        @param  id     Property Id
        @param  tokens Income tokens (whole) to return_

### issueNextPayoutOrder

```solidity
function issueNextPayoutOrder(address token) external
```

_Issues the order at the front of `token`'s payout queue once no order of that
                token is live (see PayoutOrder). Permissionless: amounts and IBANs were fixed
                at completeRaise and the queue order is fixed too, so the caller only decides
                when, never what, to whom, or who goes first.
        @param  token Payment token (EURe)_

### payoutQueueLength

```solidity
function payoutQueueLength(address token) external view returns (uint256)
```

_Number of properties waiting in `token`'s payout queue_

### _payFees

```solidity
function _payFees(uint256 id, struct TokenFactory.PropertyInfo p) internal
```

_Sends the raise's platform and owners fees to the treasury_

### _issuePayoutOrder

```solidity
function _issuePayoutOrder(uint256 id, address token) internal
```

_Approves a (new) order message for property `id` and makes it the live order of `token`_

### approveProperty

```solidity
function approveProperty(uint256 id, uint256 raiseDeadline, uint256 newAmountNoIncome) external
```

_Approves property to start raise. If `newAmountNoIncome` differs from the
                 supply set at createProperty, the no-income ("Common") token is redeployed
                 with the new supply and `assetNoIncome` is repointed at it — safe only because
                 buyTokens requires `approved`, so nobody can hold the old token yet.
        @dev     It emits an `ApproveProperty` event, and a `NoIncomeSupplyUpdated` event if
                 the no-income supply was changed.
        @param   id Property Id
        @param   raiseDeadline when the raise will end
        @param   newAmountNoIncome desired supply for the no-income token (pass the existing
                 property[id].amountNoIncome to leave it unchanged)_

### cancelProperty

```solidity
function cancelProperty(uint256 id) external
```

_In case Hesty or property Manager gives up from raising funds for property
                 allow users to claim back their funds
        @dev     It emits a `CancelProperty` event
        @param   id Property Id_

### setPlatformFee

```solidity
function setPlatformFee(uint256 newFee) external
```

_Function to change platform fee
        @dev     It emits a `NewPlatformFee` event.
        @dev     Fee must be lower than total amount raised
        @param   newFee New platform fee_

### setOwnersFee

```solidity
function setOwnersFee(uint256 id, uint256 newFee) external
```

_Function to change owners fee
        @dev     It emits a `NewOwnersFee` event.
        @dev     Fee must be lower than total amount raised
        @param   newFee New owners fee_

### setNewPropertyOwnerReceiverAddress

```solidity
function setNewPropertyOwnerReceiverAddress(uint256 id, address newAddress) external
```

_Function to change owners address where he will receive funds
        @dev    It emits a `NewPropertyOwnerAddrReceiver` event.
        @dev    A Hesty admin can only change it before the raise is approved (no funds held
                yet). After that only the current receiver itself can move it, so Hesty can't
                redirect where escrowed funds are released to.
        @param  id Property Id
        @param  newAddress New Property Owner Address_

### setOwnerIban

```solidity
function setOwnerIban(uint256 id, string iban) external
```

_Sets the developer IBAN Monerium pays out to when the raise completes.
                Set by a Hesty admin or the receiver (ownerExchAddr), only before approval:
                the IBAN is fixed at project approval for everyone, developer included.
                Empty string = no Monerium payout (share is transferred on-chain to ownerExchAddr).
        @param  id Property Id
        @param  iban IBAN, uppercase without spaces (e.g. "PT50000201231234567890154")_

### extendRaiseForProperty

```solidity
function extendRaiseForProperty(uint256 id, uint256 newDeadline) external
```

_Function to extend property raise deadline
        @param  id Property id
        @param  newDeadline The deadline for the raise_

### setMinInvAmount

```solidity
function setMinInvAmount(uint256 newMinInv) external
```

_Function to set minimum investment amount
        @param  newMinInv Minimum Investment Amount_

### setTreasury

```solidity
function setTreasury(address newTreasury) external
```

_Function to set a new treasury address
        @dev    It emits a `NewTreasury` event.
        @param  newTreasury The new treasury address_

### setIssuanceContract

```solidity
function setIssuanceContract(address newIssuanceCtr) external
```

_Function to set a new Issuance Contract
        @dev    It emits a `NewIssuanceContract` event.
        @param  newIssuanceCtr The new Issuance Contract_

### addWhitelistedToken

```solidity
function addWhitelistedToken(address newToken) external
```

### setMoneriumToken

```solidity
function setMoneriumToken(address token, bool enabled) external
```

_Marks a token as redeemable by Monerium (EURe), enabling IBAN payouts for it_

### approveMoneriumLink

```solidity
function approveMoneriumLink() external
```

_Approves Monerium's link message, so this contract can be linked to Hesty's
                Monerium profile (submit "0x" as the signature to Monerium's API).
                Linking alone can't move funds: payouts still need an order approved by
                completeRaise().
                The approval is permanent: Monerium drops the link if it is withdrawn, so there
                is no way to revoke it, and pausing the contracts doesn't affect it
                (isValidSignature has no pause check)._

### isValidSignature

```solidity
function isValidSignature(bytes32 hash, bytes) external view returns (bytes4)
```

_EIP-1271. Returns the magic value for message hashes this contract approved
                on-chain (link message, live payout orders). The signature is ignored:
                Monerium's on-chain flow submits "0x"._

### removeWhitelistedToken

```solidity
function removeWhitelistedToken(address oldToken) external
```

