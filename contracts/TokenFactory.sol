// SPDX-License-Identifier: MIT
pragma solidity 0.8.19;

import "@openzeppelin/contracts/security/ReentrancyGuard.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {MoneriumOrder} from "./libraries/MoneriumOrder.sol";
import {PropertyToken} from "./PropertyToken.sol";
import "./interfaces/IHestyAccessControl.sol";
import "./interfaces/ITokenFactory.sol";
import {IIssuance} from "./interfaces/IIssuance.sol";
import "./Constants.sol";

/*

    @title Token Factory

    @notice Manages issuance of property tokens, stores them until they are bought
            and manages the distribution of revenue through holders. Allows
            investors to also claim the investment returns.
            In case the property fails to raise then allows users to claim
            funds back.

    @author Pedro G. S. Ferreira

    .##.....##.########.########.#########.##....##.
    .##.....##.##.......##..........##......##..##.
    .##.....##.##.........##........##........##.
    .#########.########.....##......##........##.
    .##.....##.##..........##.......##........##.
    .##.....##.##.........##........##........##.
    .##.....##.########.########....##........##.

*/

contract TokenFactory is
ReentrancyGuard,
IERC1271,
Constants {

    /// @notice EIP-1271 magic value returned for approved message hashes
    bytes4  public constant ERC1271_MAGIC_VALUE = 0x1626ba7e;

    /// @notice Payout order timestamps are set this far ahead. Monerium accepts an order whose
    ///         timestamp is at most 5 minutes old or in the future, so the order can be placed
    ///         with Monerium until ~ORDER_TIME_OFFSET after it is approved.
    uint256 public constant ORDER_TIME_OFFSET = 3 days;

    /// @notice After Monerium rejects a payout, for this long Hesty can resubmit it (same IBAN and
    ///         amount) and the developer can withdraw it on-chain instead; only after it can
    ///         Hesty cancel the raise and refund the investors
    uint256 public constant RESUBMIT_WINDOW   = 5 days;

    /// @notice If Monerium gives no final state (processed / rejected) this long after an order
    ///         is approved, Hesty can cancel the raise and refund the investors
    uint256 public constant PAYOUT_TIMEOUT    = 30 days;

    IHestyAccessControl public ctrHestyControl;     // Hesty Access Control Contract
    IIssuance           public ctrHestyIssuance;    // Hesty Tokens Issuance Logic

    uint256 public propertyCounter;         // Number of properties created until now
    uint256 public minInvAmount;            // Minimum amount allowed to invest
    uint256 public platformFeeBasisPoints;  // Investment Fee charged by Hesty (in Basis Points)
    address public treasury;                // Address that will receive Hesty fees revenue
    bool    public initialized;            // Checks if the contract is already initialized

    mapping(uint256 => PropertyInfo)    public property;                // Stores properties info
    mapping(uint256 => uint256)         public platformFee;             // (Property id => fee amount) The fee earned by the platform on every investment
    mapping(uint256 => uint256)         public ownersPlatformFee;       // The fee earned by the platform on every investment
    mapping(uint256 => uint256)         public propertyOwnerShare;      // The amount reserved to propertyOwner
    mapping(uint256 => uint256)         public ownersFeeBasisPoints;    // Owners Fee charged by Hesty (in Basis Points) in each project
    mapping(uint256 => bool)            public deadProperty;            // After Canceled can no longer be approved
    mapping(address => bool)            public tokensWhitelist;         // Payment Token whitelist

    mapping(address => mapping(uint256 => uint256)) public userInvested;    // Amount invested by each user in each property
    mapping(address => mapping(uint256 => uint256)) public feeChargedToUser;// Fee charged to each user in each property
    mapping(address => mapping(uint256 => uint256)) public rightForTokens;  // Amount of tokens that each user bought
    mapping(address => mapping(uint256 => uint256)) public rightForTokensNoIncome; // Amount of no-income tokens that each user bought
    // Running total of income-asset tokens actually handed out via getInvestmentTokens.
    // distributeRevenue() requires this to equal `raised` before it will run: PropertyToken
    // snaps a recipient's dividend checkpoint to "fully caught up" the instant tokens are
    // credited to them, so any revenue distributed while a buyer's tokens are still sitting
    // unclaimed in this contract would be permanently unclaimable by that buyer.
    mapping(uint256 => uint256)                     public delivered;
    // Payment tokens actually received by this contract through buyTokens() (excluding fees).
    // The threshold is checked against this, not `raised`, because `raised` also counts
    // off-chain allocations from adminBuyTokens() that bring no funds into escrow. Otherwise
    // an admin could push a raise over its threshold and trigger a release of investors' money.
    mapping(uint256 => uint256)                     public fundsRaised;

    /*
        Monerium payouts (EIP-1271).
        This contract is linked to Hesty's Monerium profile. For properties with an
        `ownerIban`, completeRaise() does not transfer the owner's share: it reserves it and
        approves a Monerium redeem order "Send EUR <amount> to <ownerIban> at <time>".
        Monerium verifies the order through isValidSignature() and then burns the EURe from
        this contract and pays the developer by SEPA. Only the contract's own rules can
        approve an order.

        The raise stays locked until Monerium's final state, which a funds manager records
        from Monerium's order.updated webhook (the contract can't see it):
          - processed: confirmPayoutProcessed() closes the order and only then releases the
            platform and owners fees to the treasury;
          - rejected: confirmPayoutRejected(). For RESUBMIT_WINDOW after each rejection, Hesty
            can resubmit it once (resubmitPayout: same IBAN, fixed at approval, and same amount;
            new date) and the developer can instead withdraw its share on-chain to ownerExchAddr
            (claimPayoutOnChain; fees then go to the treasury). After the window, Hesty can
            cancel the raise (cancelFailedPayout) and every income token holder is refunded in
            EURe (claimRefund);
          - no final state within PAYOUT_TIMEOUT: Hesty can cancel the raise the same way.
        No investor refund or cancellation is possible before one of those.

        At most ONE order per payment token is live (approved or rejected-but-unresolved) at any
        time. A burn can't be attributed to an order on-chain, only seen as the balance falling
        short of `totalHeld`; with a single live order any shortfall (or EURe minted back after
        a rejection) can only belong to that order, so it is always attributed to the right
        property and nobody decides where it goes. Other completed raises wait in a
        first-in-first-out queue per token (amount reserved, no order approved yet); once the
        live order is closed anyone can issue the next one with issueNextPayoutOrder().

        Order states: queued   (amount > 0, hash == 0, !settled) - in payoutQueue[token]
                      live     (hash != 0, !settled, rejectedAt == 0) - approved, liveOrderOf[token]
                      rejected (hash != 0, !settled, rejectedAt > 0) - not approved, still holds the slot
                      closed   (settled) - processed, claimed on-chain or cancelled
    */
    struct PayoutOrder {
        uint256 amount;        // EURe (token units) in the order, a whole number of cents
        uint256 timestamp;     // Timestamp written in the (last issued) order message
        bytes32 hash;          // EIP-191 hash of the order message (approved while live, 0 while queued)
        bool    settled;       // Closed: processed, claimed on-chain (claimPayoutOnChain) or cancelled
        bool    resubmitted;   // Already resubmitted once after a rejection (resubmitPayout)
        uint256 rejectedAt;    // When Monerium's rejection was recorded (0 = not rejected)
    }

    mapping(uint256 => string)       public ownerIban;          // Developer IBAN for Monerium payouts (empty = pay ownerExchAddr on-chain)
    mapping(uint256 => PayoutOrder)  public payoutOrders;       // Queued/live/closed payout order of each property
    mapping(bytes32 => bool)         public approvedHashes;     // Message hashes this contract "signs" (EIP-1271)
    mapping(address => bool)         public moneriumTokens;     // Tokens Monerium can redeem (EURe)
    mapping(address => uint256)      public totalHeld;          // Token balance this contract owes (raises in progress + reserved payouts)
    mapping(address => uint256)      public liveOrderOf;        // Payment token => property id + 1 of its live order (0 = none)
    mapping(address => uint256[])    public payoutQueue;        // Payment token => property ids waiting for an order, in order
    mapping(address => uint256)      public payoutQueueHead;    // Payment token => index of the next entry of payoutQueue to issue
    mapping(uint256 => uint256)      public refundPool;         // EURe left to refund for a cancelled raise (cancelFailedPayout)
    mapping(uint256 => uint256)      public refundTokens;       // Income tokens (whole) not refunded yet for a cancelled raise

    //Events
    event              InitializeFactory( address ctrHestyIssuance_);
    event                 CreateProperty(uint256 id);
    event           NewIssuanceContract(address newIssuanceCtr);
    event                    NewTreasury(address newTreasury);
    event   NewPropertyOwnerAddrReceiver(uint256 indexed propertyId, address newAddress);
    event                  NewInvestment(uint256 indexed propertyId, address investor, uint256 amount, uint256 amountSpent, uint256 date);
    event                 RevenuePayment(uint256 indexed propertyId, uint256 amount);
    event                 CancelProperty(uint256 propertyId);
    event                 NewPlatformFee(uint256 newFee);
    event            NewPropertyDeadline(uint256 propertyId, uint256 newDeadline);
    event                   NewOwnersFee(uint256 indexed id, uint256 newFee);
    event         NewMinInvestmentAmount(uint256 minInvestmentAmount);
    event                   ClaimProfits(address indexed user, uint256 propertyId);
    event                  CompleteRaise(uint256 propertyId);
    event                   RecoverFunds(address indexed user, uint256 propertyId);
    event                ApproveProperty(uint256 propertyId, uint256 newDeadline);
    event      NoIncomeSupplyUpdated(uint256 indexed propertyId, address oldAsset, address newAsset, uint256 newAmountNoIncome);
    event            GetInvestmentTokens(address indexed user, uint256 propertyId);
    event              AddWhitelistToken(address token);
    event                   NewOwnerIban(uint256 indexed propertyId, string iban);
    event               MoneriumTokenSet(address indexed token, bool enabled);
    event      MoneriumLinkMessageApproved(bytes32 hash);
    event              PayoutOrderQueued(uint256 indexed propertyId, uint256 amount);
    event              PayoutOrderIssued(uint256 indexed propertyId, bytes32 hash, uint256 amount, string message);
    event                 PayoutRejected(uint256 indexed propertyId, bytes32 hash);
    event                  PayoutSettled(uint256 indexed propertyId, bytes32 hash, uint256 amount);
    event                PayoutCancelled(uint256 indexed propertyId, uint256 refundPool);
    event           PayoutClaimedOnChain(uint256 indexed propertyId, address to, uint256 amount);
    event                         Refund(address indexed user, uint256 indexed propertyId, uint256 tokens, uint256 amount);
    event           RemoveWhitelistToken(address token);


    struct PropertyInfo{
        uint256 price;          // Price for each property token
        uint256 amountToSell;   // Amount of tokens to sell, stored in wei (amount * 1 ether) —
                                 // `raised` below is tracked in whole tokens, so cap checks must
                                 // compare `raised * 1 ether` against amountToSell (see buyTokens
                                 // and adminBuyTokens).
        uint256 threshold;      // Amount necessary to proceed with investment
        uint256 raised;         // Amount of income tokens sold, in whole tokens (not wei)
        uint256 raiseDeadline;  // When the fundraising ends
        bool    isCompleted;    // Checks if the raise is completed
        bool    approved;       // Checks if the raise can start
        bool    extended;       // Checks if the raise was already extended
        address owner;          // Hesty owner
        address ownerExchAddr;  // Property Owner/Manager exchange address to receive EUROC
        IERC20 paymentToken;    // Token used to buy property tokens/assets
        address asset;          // Property token contract (income-bearing / "preferred")
        IERC20 revenueToken;    // Revenue token for investors
        // Second token deployed for the same property, sharing price/threshold/raise
        // deadline with `asset` but with its own (independently sized) supply. It behaves
        // exactly like `asset` on purchase — buying `amount` income tokens issues the same
        // `amount` of this one too — except distributeRevenue() never feeds it: it is
        // intentionally excluded from PropertyToken revenue sharing (a "common"/non-preferred
        // share class).
        address assetNoIncome;
        uint256 amountNoIncome; // Supply of `assetNoIncome`, in whole tokens (not wei) — see approveProperty
        string  name;           // Base name passed to createProperty, reused if assetNoIncome is redeployed
        string  symbol;         // Base symbol passed to createProperty, reused if assetNoIncome is redeployed

    }


    /**
        @dev    Constructor for Token Factory
        @param  fee Investment fee charged by Hesty (in Basis Points)
        @param  treasury_ The Multi-Signature Address that will receive Hesty fees revenue
        @param  minInvAmount_ Minimum amount a user can invest
        @param  ctrHestyControl_ Contract that manages access to certain functions
    */
    constructor(
        uint256 fee,
        address treasury_,
        uint256 minInvAmount_,
        address ctrHestyControl_
    ){

        require(fee < MAX_FEE_POINTS, "Invalid Platform Fee");

        platformFeeBasisPoints  = fee;
        minInvAmount            = minInvAmount_;
        treasury                = treasury_;
        initialized             = false;
        ctrHestyControl         = IHestyAccessControl(ctrHestyControl_);

    }

    /**
        @dev Checks that `msg.sender` is an Admin
    */
    modifier onlyAdmin(){
        ctrHestyControl.onlyAdmin(msg.sender);
        _;
    }

    /**
        @dev Checks that `msg.sender` is an Admin
    */
    modifier onlyFundsManager(){
        ctrHestyControl.onlyFundsManager(msg.sender);
        _;
    }

    /**
        @dev Checks that contract is initialized
    */
    modifier onlyWhenInitialized(){
        require(initialized, "Not yet init");
        _;
    }

    /**
        @dev Checks that `msg.sender` is not blacklisted
    */
    modifier whenNotBlackListed(){
        require(!ctrHestyControl.blackList(msg.sender), "Blacklisted");
        _;
    }

    /**
        @dev Checks that `msg.sender` has is KYC approved
    */
    modifier whenKYCApproved(address user){
        require(ctrHestyControl.kycCompleted(user), "No KYC Made");
        _;
    }

    /**
        @dev Checks that contracts are not paused
    */
    modifier whenNotAllPaused(){
        require(!ctrHestyControl.paused(), "All Hesty Paused");
        _;
    }

    /**
        @dev    Initialized Token Factory Contract
        @dev    It emits a `InitializeFactory` event.
    */
    function initialize(
        address ctrHestyIssuance_) external onlyAdmin{

        require(!initialized, "Already init");

        initialized       = true;
        ctrHestyIssuance = IIssuance(ctrHestyIssuance_);

        emit InitializeFactory(ctrHestyIssuance_);

    }

    /**===================================================
        NON OWNER STATE MODIFIABLE FUNTIONS
    ======================================================**/

    /**
        @dev    Issues a new property token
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
        @return Property id
    */
    function createProperty(
        uint256 amount,
        uint256 amountNoIncome,
        uint256 listingTokenFee,
        uint256 tokenPrice,
        uint256 threshold,
        address paymentToken,
        address revenueToken,
        string memory name,
        string memory symbol
    ) external whenKYCApproved(msg.sender) onlyWhenInitialized whenNotAllPaused whenNotBlackListed returns(uint256) {

        require(tokensWhitelist[paymentToken] && tokensWhitelist[revenueToken], "Invalid pay token");
        require( listingTokenFee < MAX_FEE_POINTS, "Fee must be valid");

        // Income-bearing token: entitled to a share of distributeRevenue() payouts.
        address newAsset = IIssuance(ctrHestyIssuance).createPropertyToken(
            amount,
            address(revenueToken),
            name,
            symbol,
            address(ctrHestyControl),
            ctrHestyControl.owner() );

        // Non-preferred/common token for the same property. It is a plain PropertyToken
        // like `newAsset` (same buy/claim mechanics), just deployed with its own supply
        // (amountNoIncome) and never wired into distributeRevenue, so it never accrues
        // dividends — see PropertyInfo.assetNoIncome above for the invariant this relies on.
        address newAssetNoIncome = IIssuance(ctrHestyIssuance).createPropertyToken(
            amountNoIncome,
            address(revenueToken),
            string.concat(name, " Common"),
            string.concat(symbol, "C"),
            address(ctrHestyControl),
            ctrHestyControl.owner() );

        // Assigned field-by-field (rather than one PropertyInfo(...) literal) to avoid
        // "stack too deep" — too many live locals for a single expression here.
        PropertyInfo storage newProp = property[propertyCounter++];
        newProp.price          = tokenPrice;
        newProp.amountToSell   = amount * 1 ether;
        newProp.threshold      = threshold;
        newProp.owner          = msg.sender;
        newProp.ownerExchAddr  = msg.sender;
        newProp.paymentToken   = IERC20(paymentToken);
        newProp.asset          = newAsset;
        newProp.revenueToken   = IERC20(revenueToken);
        newProp.assetNoIncome  = newAssetNoIncome;
        newProp.amountNoIncome = amountNoIncome;
        newProp.name           = name;
        newProp.symbol         = symbol;

        ownersFeeBasisPoints[propertyCounter - 1] = listingTokenFee;

        emit CreateProperty(propertyCounter - 1);

        return propertyCounter - 1;
    }


    /**
        @dev    Function to buy property tokens
        @dev    It emits a `NewInvestment` event.
        @dev    Transfers the investment cost plus platform fee into this contract (escrow)
        @param  onBehalfOf User credited with the tokens
        @param  id Property id
        @param  amount Amount of tokens that user wants to buy
    */
    function buyTokens(
        address onBehalfOf,
        uint256 id,
        uint256 amount
    ) external nonReentrant whenNotAllPaused whenKYCApproved(msg.sender) whenKYCApproved(onBehalfOf) whenNotBlackListed{

        PropertyInfo storage p = property[id];

        // Calculate how much costs to buy tokens
        uint256 boughtTokensPrice = amount * p.price;

        // Require that raise is still active and not expired
        require(p.raiseDeadline >= block.timestamp, "Raise expired");
        require(boughtTokensPrice >= minInvAmount, "Lower than min");
        require(p.approved && !p.isCompleted, "Property Not For Sale");
        // `raised` is whole tokens but `amountToSell` is wei — scale before comparing.
        require((p.raised + amount) * 1 ether <= p.amountToSell, "Too much raised");

        // Calculate the investment fee and then get the total investment cost
        uint256 fee    = boughtTokensPrice * platformFeeBasisPoints / BASIS_POINTS;
        uint256 total  = boughtTokensPrice + fee;

        // Charge investment cost from user
        SafeERC20.safeTransferFrom(p.paymentToken,msg.sender, address(this), total);
        totalHeld[address(p.paymentToken)] += total;

        // Store Platform fee and user Invested Amount Paid
        platformFee[id]                += fee;
        fundsRaised[id]                += boughtTokensPrice;
        userInvested[msg.sender][id]   += boughtTokensPrice;
        feeChargedToUser[msg.sender][id] += fee;
        rightForTokens[onBehalfOf][id] += amount;
        // Buying `amount` income tokens always issues the same `amount` of the no-income
        // (common) token too — one purchase, one price, both token classes credited 1:1.
        rightForTokensNoIncome[onBehalfOf][id] += amount;

        /// @dev Calculate owners fee
        uint256 ownersFee = boughtTokensPrice * ownersFeeBasisPoints[id] / BASIS_POINTS;

        ownersPlatformFee[id]  += ownersFee;
        propertyOwnerShare[id] += boughtTokensPrice - ownersFee;

        p.raised     += amount;

        emit NewInvestment(id, onBehalfOf, amount, boughtTokensPrice, block.timestamp);
    }



    /*
        @dev    Distribution of revenue through property token holders
        @dev    It emits a `RevenuePayment` event.
        @param  id Property id
        @param  amount The amount of funds in EURC to distribute
    */
    function distributeRevenue(uint256 id, uint256 amount) external nonReentrant whenNotAllPaused{

        PropertyInfo storage p = property[id];

        require(p.isCompleted, "Time not valid");
        // Every buyer must have called getInvestmentTokens() first — see `delivered` above
        // for why: distributing revenue to unclaimed tokens permanently loses it.
        require(delivered[id] == p.raised, "Not all tokens claimed");

        SafeERC20.safeTransferFrom(p.revenueToken, msg.sender, address(this), amount);
        SafeERC20.forceApprove(p.revenueToken, p.asset, amount);
        PropertyToken(p.asset).distributionRewards(amount);

        emit RevenuePayment(id, amount);

    }

    /*
        @dev    Get Property Tokens after property raize is complete
        @dev    It emits a `GetInvestmentTokens` event.
        @param  user User address
        @param  id Property id
    */
    function getInvestmentTokens(address user, uint256 id) external nonReentrant whenNotAllPaused{

        PropertyInfo storage p = property[id];

        require(p.isCompleted, "Time not valid");

        // Transfer Asset to buyer
        if(rightForTokens[user][id] > 0){
            SafeERC20.safeTransfer(IERC20(p.asset), user, rightForTokens[user][id] * 1 ether);
            delivered[id] += rightForTokens[user][id]; // gates distributeRevenue(), see `delivered`
            rightForTokens[user][id] = 0;
        }

        // Transfer non-preferred (no income) Asset to buyer. Not tracked in `delivered`:
        // this token never receives revenue, so there is nothing to gate for it.
        if(rightForTokensNoIncome[user][id] > 0){
            SafeERC20.safeTransfer(IERC20(p.assetNoIncome), user, rightForTokensNoIncome[user][id] * 1 ether);
            rightForTokensNoIncome[user][id] = 0;
        }

        emit GetInvestmentTokens(user, id);
    }

    /*
        @dev    Claim Investment returns
        @dev    It emits a `ClaimProfits` event.
        @param  user that will receive investment returns
        @param  id Property id
    */
    function claimInvestmentReturns(address user, uint256 id) external nonReentrant whenNotAllPaused{

        PropertyInfo storage p = property[id];

        require(p.isCompleted, "Time not valid");

        PropertyToken(p.asset).claimDividensExternal(user);

        emit ClaimProfits(user, id);
    }

    /*
        @dev    Claim Investment returns
        @dev    It emits a `RecoverFunds` event.
        @param  user that will receive recover investment
        @param  id Property id
    */
    function recoverFundsInvested(address user, uint256 id) external nonReentrant whenNotAllPaused {

        PropertyInfo storage p = property[id];

        require(p.raiseDeadline < block.timestamp && !p.isCompleted, "Time not valid"); // @dev it must be < not <=
        // A cancelled property is always refundable, even if the threshold was reached -
        // otherwise funds would be locked forever (completeRaise refuses cancelled raises).
        require(deadProperty[id] || !thresholdMet(id), "Threshold reached, cannot recover funds");

        uint256 amount         = userInvested[user][id] + feeChargedToUser[user][id];
        userInvested[user][id] = 0;
        rightForTokens[user][id] = 0;
        rightForTokensNoIncome[user][id] = 0;
        feeChargedToUser[user][id] = 0;

        totalHeld[address(p.paymentToken)] -= amount;
        SafeERC20.safeTransfer(p.paymentToken, user, amount);

        emit RecoverFunds(user, id);

    }

    /**=====================================
        Viewable Functions
    =========================================*/

    /**
        @dev    Checks if the funds actually held in escrow for property `id` reach its threshold
        @param  id Property Id
        @return If the minimum raise was reached with real (on-chain) funds
    */
    function thresholdMet(uint256 id) public view returns(bool){
        return fundsRaised[id] >= property[id].threshold;
    }

    /**
        @dev    Returns Property representative token
        @param id Property Id
        @return Property Token
    */
    function getPropertyInfo(uint256 id) external view returns(address, address){
        return (address(property[id].asset), address(property[id].revenueToken));
    }



    /**===================================================
       OWNER STATE MODIFIABLE FUNTIONS
   ======================================================**/

    /*
        @dev    Buy Tokens without spending funds, this helpful for offchain investments
        @dev    It emits a `NewInvestment` event.
        @param  id Property id
        @param  buyer The user who will receive the property tokens
        @param  amount The amount of property tokens to buy
    */
    function adminBuyTokens(uint256 id, address buyer, uint256 amount) whenKYCApproved(buyer) external nonReentrant onlyFundsManager{

        PropertyInfo storage p    = property[id];

        // Require that raise is still active and not expired
        require(p.raiseDeadline >= block.timestamp, "Raise expired");
        // Same guard as buyTokens(): no allocations on unapproved, cancelled or completed raises.
        require(p.approved && !p.isCompleted, "Not active");
        // `raised` is whole tokens but `amountToSell` is wei — scale before comparing.
        require((p.raised + amount) * 1 ether <= p.amountToSell, "Too much raised");

        // Calculate how much costs to buy tokens
        uint256 boughtTokensPrice = amount * p.price;

        rightForTokens[buyer][id] += amount;
        rightForTokensNoIncome[buyer][id] += amount;

        p.raised += amount;

        emit NewInvestment(id, buyer, amount, boughtTokensPrice, block.timestamp);
    }

    /**
        @dev    Function to complete the property Raise and release escrowed funds.
                Permissionless: anyone can call it, but it only succeeds when the escrow
                rules hold, so no party (Hesty included) decides when funds are released:
                  - the raise is approved, not cancelled and not completed yet
                  - funds actually received reach the threshold (see `fundsRaised`)
                  - the raise is closed: deadline passed, or every token is sold
        @dev    It emits a `CompleteRaise` event.
        @dev    Send funds to property owner exchange address and fees to
                platform multisig
        @param  id Property Id
    */
    function completeRaise(uint256 id) external nonReentrant whenNotAllPaused{

        PropertyInfo storage p = property[id];

        require(p.approved && !p.isCompleted, "Canceled or Already Completed");
        require(thresholdMet(id), "Threshold not met");
        require(p.raiseDeadline < block.timestamp || p.raised * 1 ether == p.amountToSell, "Raise still open");

        property[id].isCompleted = true;

        address token = address(p.paymentToken);
        uint256 share = propertyOwnerShare[id];

        // Monerium payout: whole cents only (Monerium can't redeem sub-cent amounts)
        uint256 amount;
        if(bytes(ownerIban[id]).length != 0){
            uint256 centUnit = 10 ** (IERC20Metadata(token).decimals() - 2);
            amount = share - share % centUnit;
        }

        if(amount == 0){
            /// @dev No IBAN: release fees and send property owners their share on-chain
            _payFees(id, p);
            propertyOwnerShare[id] = 0;
            totalHeld[token] -= share;
            SafeERC20.safeTransfer(p.paymentToken, p.ownerExchAddr, share);
        } else {
            /// @dev Monerium payout: everything stays here until Monerium's final state (see
            ///      PayoutOrder). Approve the order, or queue it behind the live order / anyone waiting.
            payoutOrders[id].amount = amount;
            if(liveOrderOf[token] == 0 && payoutQueueHead[token] == payoutQueue[token].length){
                _issuePayoutOrder(id, token);
            } else {
                payoutQueue[token].push(id);
                emit PayoutOrderQueued(id, amount);
            }
        }

        emit CompleteRaise(id);
    }

    /**
        @dev    Records that Monerium executed the payout order (final state `processed`, from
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
        @param  id Property Id
    */
    function confirmPayoutProcessed(uint256 id) external onlyFundsManager nonReentrant{

        PayoutOrder storage o = payoutOrders[id];
        PropertyInfo storage p = property[id];
        address token = address(p.paymentToken);

        require(o.hash != bytes32(0) && !o.settled, "No live order");
        require(IERC20(token).balanceOf(address(this)) < totalHeld[token], "Burn not detected");

        approvedHashes[o.hash] = false;
        liveOrderOf[token] = 0;
        o.settled = true;
        totalHeld[token] -= o.amount;

        _payFees(id, p);
        uint256 dust = propertyOwnerShare[id] - o.amount;
        propertyOwnerShare[id] = 0;
        if(dust > 0){
            totalHeld[token] -= dust;
            SafeERC20.safeTransfer(p.paymentToken, p.ownerExchAddr, dust);
        }

        emit PayoutSettled(id, o.hash, o.amount);
    }

    /**
        @dev    Records that Monerium rejected the payout order (final state `rejected`, from
                Monerium's order.updated webhook) and revokes its approval. The order keeps the
                token's live slot, so EURe Monerium burned before rejecting and mints back is
                still attributed to this property. Opens RESUBMIT_WINDOW for Hesty to resubmit
                it (resubmitPayout); after it, Hesty can cancel the raise and refund the
                investors (cancelFailedPayout).
        @param  id Property Id
    */
    function confirmPayoutRejected(uint256 id) external onlyFundsManager nonReentrant{

        PayoutOrder storage o = payoutOrders[id];

        require(o.hash != bytes32(0) && !o.settled && o.rejectedAt == 0, "No live order");

        approvedHashes[o.hash] = false;
        o.rejectedAt = block.timestamp;

        emit PayoutRejected(id, o.hash);
    }

    /**
        @dev    Hesty (admin) resubmits a rejected payout, within RESUBMIT_WINDOW of the rejection
                and only once: a new order for the same IBAN (fixed at approval) and the same
                amount, with a new date (Monerium rejects repeated messages). Refused while EURe
                burned for the rejected order hasn't been minted back yet.
        @param  id Property Id
    */
    function resubmitPayout(uint256 id) external onlyAdmin nonReentrant{

        PayoutOrder storage o = payoutOrders[id];
        address token = address(property[id].paymentToken);

        require(o.rejectedAt != 0 && !o.settled && !o.resubmitted, "Not resubmittable");
        require(block.timestamp <= o.rejectedAt + RESUBMIT_WINDOW, "Window closed");
        require(IERC20(token).balanceOf(address(this)) >= totalHeld[token], "Unsettled burn");

        o.resubmitted = true;
        o.rejectedAt  = 0;

        _issuePayoutOrder(id, token);
    }

    /**
        @dev    The developer (ownerExchAddr) withdraws a rejected payout on-chain instead of
                through Monerium: within RESUBMIT_WINDOW of the rejection, the whole owner share
                is transferred in EURe to ownerExchAddr (fixed since completion) and the fees
                are released to the treasury, as if processed. Refused while EURe burned for the
                rejected order hasn't been minted back yet (it would be paid twice otherwise).
        @param  id Property Id
    */
    function claimPayoutOnChain(uint256 id) external nonReentrant whenNotAllPaused{

        PayoutOrder  storage o = payoutOrders[id];
        PropertyInfo storage p = property[id];
        address token = address(p.paymentToken);

        require(msg.sender == p.ownerExchAddr, "Not property owner");
        require(o.rejectedAt != 0 && !o.settled, "Not claimable");
        require(block.timestamp <= o.rejectedAt + RESUBMIT_WINDOW, "Window closed");
        require(IERC20(token).balanceOf(address(this)) >= totalHeld[token], "Unsettled burn");

        liveOrderOf[token] = 0;
        o.settled = true;

        _payFees(id, p);
        uint256 share = propertyOwnerShare[id];
        propertyOwnerShare[id] = 0;
        totalHeld[token] -= share;
        SafeERC20.safeTransfer(p.paymentToken, msg.sender, share);

        emit PayoutClaimedOnChain(id, msg.sender, share);
    }

    /**
        @dev    Cancels a completed raise whose Monerium payout failed, and opens refunds for the
                property token holders (claimRefund). Only Hesty (admin), and only when:
                  - the payout was rejected and RESUBMIT_WINDOW has passed since, without it
                    being resubmitted or withdrawn on-chain by the developer; or
                  - Monerium gave no final state PAYOUT_TIMEOUT after the order was issued;
                and no EURe of it is burned (a burn means it is being paid: confirm it instead).
                Everything investors paid for the raise is still here (fees are only released on
                `processed`). Off-chain allocations (adminBuyTokens) brought no EURe, so the
                caller deposits their share in the same transaction: every income token is then
                refunded the same amount, whoever holds it.
        @param  id Property Id
    */
    function cancelFailedPayout(uint256 id) external onlyAdmin nonReentrant{

        PayoutOrder  storage o = payoutOrders[id];
        PropertyInfo storage p = property[id];
        address token = address(p.paymentToken);

        require(o.hash != bytes32(0) && !o.settled, "No live order");
        require(
            o.rejectedAt != 0
                ? block.timestamp > o.rejectedAt + RESUBMIT_WINDOW
                : block.timestamp >= o.timestamp - ORDER_TIME_OFFSET + PAYOUT_TIMEOUT,
            "Not cancellable"
        );
        require(IERC20(token).balanceOf(address(this)) >= totalHeld[token], "Unsettled burn");

        approvedHashes[o.hash] = false;
        liveOrderOf[token] = 0;
        o.settled = true;
        deadProperty[id] = true;

        uint256 paid = propertyOwnerShare[id] + platformFee[id] + ownersPlatformFee[id];
        propertyOwnerShare[id] = 0;
        platformFee[id]        = 0;
        ownersPlatformFee[id]  = 0;

        // Top-up for off-chain allocations, at the same value per token (rounded up)
        uint256 onChainTokens = fundsRaised[id] / p.price;
        uint256 topUp = (paid * (p.raised - onChainTokens) + onChainTokens - 1) / onChainTokens;
        if(topUp > 0){
            SafeERC20.safeTransferFrom(p.paymentToken, msg.sender, address(this), topUp);
            totalHeld[token] += topUp;
        }

        refundPool[id]   = paid + topUp;
        refundTokens[id] = p.raised;

        emit PayoutCancelled(id, paid + topUp);
    }

    /**
        @dev    Refund after cancelFailedPayout: the caller is paid its share of the refund pool
                for its unclaimed token rights plus `tokens` income tokens it returns to this
                contract (whole tokens). No-income ("Common") tokens carry no refund.
                Returning tokens needs this contract to be KYC approved (PropertyToken rule).
        @param  id     Property Id
        @param  tokens Income tokens (whole) to return
    */
    function claimRefund(uint256 id, uint256 tokens) external nonReentrant whenNotAllPaused{

        PropertyInfo storage p = property[id];

        uint256 n = rightForTokens[msg.sender][id] + tokens;
        require(refundTokens[id] > 0 && n > 0, "Nothing to refund");

        rightForTokens[msg.sender][id]         = 0;
        rightForTokensNoIncome[msg.sender][id] = 0;
        if(tokens > 0){
            SafeERC20.safeTransferFrom(IERC20(p.asset), msg.sender, address(this), tokens * 1 ether);
        }

        uint256 amount = refundPool[id] * n / refundTokens[id];
        refundPool[id]   -= amount;
        refundTokens[id] -= n;
        totalHeld[address(p.paymentToken)] -= amount;

        SafeERC20.safeTransfer(p.paymentToken, msg.sender, amount);

        emit Refund(msg.sender, id, n, amount);
    }

    /**
        @dev    Issues the order at the front of `token`'s payout queue once no order of that
                token is live (see PayoutOrder). Permissionless: amounts and IBANs were fixed
                at completeRaise and the queue order is fixed too, so the caller only decides
                when, never what, to whom, or who goes first.
        @param  token Payment token (EURe)
    */
    function issueNextPayoutOrder(address token) external nonReentrant whenNotAllPaused{

        require(liveOrderOf[token] == 0, "Another order is live");

        uint256[] storage queue = payoutQueue[token];
        uint256 head = payoutQueueHead[token];
        require(head < queue.length, "Queue empty");

        payoutQueueHead[token] = head + 1;
        _issuePayoutOrder(queue[head], token);
    }

    /// @dev Number of properties waiting in `token`'s payout queue
    function payoutQueueLength(address token) external view returns(uint256){
        return payoutQueue[token].length - payoutQueueHead[token];
    }

    /// @dev Sends the raise's platform and owners fees to the treasury
    function _payFees(uint256 id, PropertyInfo storage p) internal{
        uint256 fees = platformFee[id] + ownersPlatformFee[id];
        platformFee[id]       = 0;
        ownersPlatformFee[id] = 0;
        totalHeld[address(p.paymentToken)] -= fees;
        SafeERC20.safeTransfer(p.paymentToken, treasury, fees);
    }

    /// @dev Approves a (new) order message for property `id` and makes it the live order of `token`
    function _issuePayoutOrder(uint256 id, address token) internal{

        PayoutOrder storage o = payoutOrders[id];
        uint256 live = liveOrderOf[token];
        require(live == 0 || live == id + 1, "Another order is live");

        // Rounded down to the minute (the message has no seconds), then moved ahead.
        // Always later than this property's previous order, so the message (Monerium's
        // idempotency key) is never a repeat of an order Monerium already saw.
        uint256 centUnit = 10 ** (IERC20Metadata(token).decimals() - 2);
        uint256 ts = (block.timestamp / 1 minutes) * 1 minutes + ORDER_TIME_OFFSET;
        if(ts <= o.timestamp) ts = o.timestamp + 1 minutes;
        string memory message = MoneriumOrder.redeemMessage(o.amount / centUnit, ownerIban[id], ts);
        bytes32 hash = MoneriumOrder.messageHash(message);

        require(!approvedHashes[hash], "Order already exists");

        o.timestamp          = ts;
        o.hash               = hash;
        approvedHashes[hash] = true;
        liveOrderOf[token]   = id + 1;

        emit PayoutOrderIssued(id, hash, o.amount, message);
    }

    /**
        @dev     Approves property to start raise. If `newAmountNoIncome` differs from the
                 supply set at createProperty, the no-income ("Common") token is redeployed
                 with the new supply and `assetNoIncome` is repointed at it — safe only because
                 buyTokens requires `approved`, so nobody can hold the old token yet.
        @dev     It emits an `ApproveProperty` event, and a `NoIncomeSupplyUpdated` event if
                 the no-income supply was changed.
        @param   id Property Id
        @param   raiseDeadline when the raise will end
        @param   newAmountNoIncome desired supply for the no-income token (pass the existing
                 property[id].amountNoIncome to leave it unchanged)
    */
    function approveProperty(uint256 id, uint256 raiseDeadline, uint256 newAmountNoIncome) external onlyFundsManager{

        require(!property[id].approved, "Already Approved");
        require(!deadProperty[id], "Already Canceled");

        PropertyInfo storage p = property[id];

        if(newAmountNoIncome != p.amountNoIncome){

            address oldAssetNoIncome = p.assetNoIncome;

            address newAssetNoIncome = IIssuance(ctrHestyIssuance).createPropertyToken(
                newAmountNoIncome,
                address(p.revenueToken),
                string.concat(p.name, " Common"),
                string.concat(p.symbol, "C"),
                address(ctrHestyControl),
                ctrHestyControl.owner() );

            p.assetNoIncome    = newAssetNoIncome;
            p.amountNoIncome   = newAmountNoIncome;

            emit NoIncomeSupplyUpdated(id, oldAssetNoIncome, newAssetNoIncome, newAmountNoIncome);
        }

        p.approved      = true;
        p.raiseDeadline  = raiseDeadline;

        emit ApproveProperty(id, raiseDeadline);
    }

    /**
        @dev     In case Hesty or property Manager gives up from raising funds for property
                 allow users to claim back their funds
        @dev     It emits a `CancelProperty` event
        @param   id Property Id
    */
    function cancelProperty(uint256 id) external onlyAdmin{

        require(!property[id].isCompleted, "Already completed");

        property[id].raiseDeadline = 0; // Important to allow investors to recover funds
        property[id].approved = false;  // Prevent more investments
        deadProperty[id] = true;

        emit CancelProperty(id);
    }

    /**
        @dev     Function to change platform fee
        @dev     It emits a `NewPlatformFee` event.
        @dev     Fee must be lower than total amount raised
        @param   newFee New platform fee
    */
    function setPlatformFee(uint256 newFee) external onlyAdmin{

        require(newFee < MAX_FEE_POINTS, "Fee must be valid");
        platformFeeBasisPoints = newFee;

        emit NewPlatformFee(newFee);
    }

    /**
        @dev     Function to change owners fee
        @dev     It emits a `NewOwnersFee` event.
        @dev     Fee must be lower than total amount raised
        @param   newFee New owners fee
    */
    function setOwnersFee(uint256 id, uint256 newFee) external onlyAdmin{

        require( newFee < MAX_FEE_POINTS, "Fee must be valid");
        ownersFeeBasisPoints[id] = newFee;

        emit NewOwnersFee(id, newFee);
    }

    /**
        @dev    Function to change owners address where he will receive funds
        @dev    It emits a `NewPropertyOwnerAddrReceiver` event.
        @dev    A Hesty admin can only change it before the raise is approved (no funds held
                yet). After that only the current receiver itself can move it, so Hesty can't
                redirect where escrowed funds are released to.
        @param  id Property Id
        @param  newAddress New Property Owner Address
    */
    function setNewPropertyOwnerReceiverAddress(uint256 id, address newAddress) external{

        if(msg.sender != property[id].ownerExchAddr){
            ctrHestyControl.onlyAdmin(msg.sender);
            require(!property[id].approved, "Locked after approval");
        }
        // Not this contract: EURe sent here would have no owner and could hide a Monerium burn
        require( newAddress != address(0) && newAddress != address(this), "Address must be valid");
        require(!property[id].isCompleted, "Already completed");
        property[id].ownerExchAddr = newAddress;

        emit NewPropertyOwnerAddrReceiver(id, newAddress);
    }

    /**
        @dev    Sets the developer IBAN Monerium pays out to when the raise completes.
                Set by a Hesty admin or the receiver (ownerExchAddr), only before approval:
                the IBAN is fixed at project approval for everyone, developer included.
                Empty string = no Monerium payout (share is transferred on-chain to ownerExchAddr).
        @param  id Property Id
        @param  iban IBAN, uppercase without spaces (e.g. "PT50000201231234567890154")
    */
    function setOwnerIban(uint256 id, string calldata iban) external{

        if(msg.sender != property[id].ownerExchAddr) ctrHestyControl.onlyAdmin(msg.sender);
        // Approval comes before completion, so this also covers completed raises
        require(!property[id].approved, "Locked after approval");
        if(bytes(iban).length > 0){
            require(MoneriumOrder.isValidIban(iban), "Invalid IBAN");
            require(moneriumTokens[address(property[id].paymentToken)], "Not a Monerium token");
        }
        ownerIban[id] = iban;

        emit NewOwnerIban(id, iban);
    }

    /**
        @dev    Function to extend property raise deadline
        @param  id Property id
        @param  newDeadline The deadline for the raise
    */
    function extendRaiseForProperty(uint256 id, uint256 newDeadline) external onlyAdmin{

        PropertyInfo storage p = property[id];

        // Can't reopen an ended raise: refunds may already have been paid out of it.
        require(block.timestamp <= p.raiseDeadline, "Raise already ended");
        require(p.raiseDeadline < newDeadline && p.raiseDeadline + EXTENDED_TIME >= newDeadline  && !p.extended, "Invalid deadline");
        property[id].raiseDeadline = newDeadline;
        property[id].extended = true;

        emit NewPropertyDeadline(id, newDeadline);
    }

    /**
        @dev    Function to set minimum investment amount
        @param  newMinInv Minimum Investment Amount
    */
    function setMinInvAmount(uint256 newMinInv) external onlyAdmin{
        require(newMinInv > 0, "Amount too low");
        minInvAmount = newMinInv;

        emit NewMinInvestmentAmount(newMinInv);
    }


    /**
        @dev    Function to set a new treasury address
        @dev    It emits a `NewTreasury` event.
        @param  newTreasury The new treasury address
    */
    function setTreasury(address newTreasury) external onlyAdmin{

        require(newTreasury != address(0), "Not allowed");
        treasury = newTreasury;

        emit NewTreasury(newTreasury);
    }


    /**
        @dev    Function to set a new Issuance Contract
        @dev    It emits a `NewIssuanceContract` event.
        @param  newIssuanceCtr The new Issuance Contract
    */
    function setIssuanceContract(address newIssuanceCtr) external onlyAdmin{

        require(newIssuanceCtr != address(0), "Not allowed");
        ctrHestyIssuance = IIssuance(newIssuanceCtr);

        emit NewIssuanceContract(newIssuanceCtr);
    }

    function addWhitelistedToken(address newToken) external onlyAdmin{

        require(newToken != address(0), "Not allowed");

        tokensWhitelist[newToken] = true;

        emit AddWhitelistToken(newToken);
    }

    /**
        @dev    Marks a token as redeemable by Monerium (EURe), enabling IBAN payouts for it
    */
    function setMoneriumToken(address token, bool enabled) external onlyAdmin{
        require(IERC20Metadata(token).decimals() >= 2, "Unsupported decimals");
        moneriumTokens[token] = enabled;
        emit MoneriumTokenSet(token, enabled);
    }

    /**
        @dev    Approves Monerium's link message, so this contract can be linked to Hesty's
                Monerium profile (submit "0x" as the signature to Monerium's API).
                Linking alone can't move funds: payouts still need an order approved by
                completeRaise().
                The approval is permanent: Monerium drops the link if it is withdrawn, so there
                is no way to revoke it, and pausing the contracts doesn't affect it
                (isValidSignature has no pause check).
    */
    function approveMoneriumLink() external onlyAdmin{
        bytes32 hash = MoneriumOrder.messageHash(MoneriumOrder.LINK_MESSAGE);
        approvedHashes[hash] = true;
        emit MoneriumLinkMessageApproved(hash);
    }

    /**
        @dev    EIP-1271. Returns the magic value for message hashes this contract approved
                on-chain (link message, live payout orders). The signature is ignored:
                Monerium's on-chain flow submits "0x".
    */
    function isValidSignature(bytes32 hash, bytes memory) external view override returns (bytes4){
        return approvedHashes[hash] ? ERC1271_MAGIC_VALUE : bytes4(0xffffffff);
    }

    function removeWhitelistedToken(address oldToken) external onlyAdmin{

        require(tokensWhitelist[oldToken], "Not Found");

        tokensWhitelist[oldToken] = false;

        emit RemoveWhitelistToken(oldToken);
    }

}