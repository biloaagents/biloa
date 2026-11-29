// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @title BiloaLock
/// @notice Holds one side of an atomic swap. The payee is paid only by revealing the secret t
/// whose point T = t*G was fixed at lock time; after the deadline the payer takes the funds back.
/// No owner, no upgrade path, fee and caps fixed at deploy.
contract BiloaLock {
    uint256 public constant FEE_BPS = 3;
    uint256 public constant MAX_WINDOW = 1 hours;

    // secp256k1 group order and generator x; the generator's y is even, so its recovery id is 27.
    uint256 private constant N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
    uint256 private constant GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798;

    address public immutable usdc;
    address public immutable feeRecipient;
    uint256 public immutable maxUsdc;
    uint256 public immutable maxHype;

    enum State {
        None,
        Locked,
        Claimed,
        Refunded
    }

    struct Lock {
        address payer;
        uint48 deadline;
        State state;
        address payee;
        address token;
        uint256 amount;
        address point;
    }

    mapping(bytes32 id => Lock) public locks;
    mapping(address token => uint256) public fees;

    event Locked(
        bytes32 indexed id,
        address indexed payer,
        address indexed payee,
        address token,
        uint256 amount,
        address point,
        uint256 deadline
    );
    event Claimed(bytes32 indexed id, uint256 secret, uint256 fee);
    event Refunded(bytes32 indexed id);
    event FeesSent(address indexed token, uint256 amount);

    error BadAddress();
    error UnsupportedToken();
    error BadAmount();
    error OverCap();
    error BadDeadline();
    error Exists();
    error NotLocked();
    error Expired();
    error NotExpired();
    error BadSecret();
    error TransferFailed();

    constructor(address usdc_, address feeRecipient_, uint256 maxUsdc_, uint256 maxHype_) {
        if (usdc_.code.length == 0 || feeRecipient_ == address(0)) revert BadAddress();
        if (maxUsdc_ == 0 || maxHype_ == 0) revert BadAmount();
        usdc = usdc_;
        feeRecipient = feeRecipient_;
        maxUsdc = maxUsdc_;
        maxHype = maxHype_;
    }

    /// @notice Locks `amount` of `token` (address(0) = HYPE) for `payee`, claimable with the
    /// secret behind `point` (the address of T) until `deadline`.
    function lock(address payee, address token, uint256 amount, address point, uint256 deadline)
        external
        payable
        returns (bytes32 id)
    {
        if (payee == address(0) || payee == address(this) || point == address(0)) revert BadAddress();
        if (amount == 0) revert BadAmount();
        if (deadline <= block.timestamp || deadline > block.timestamp + MAX_WINDOW) revert BadDeadline();

        if (token == address(0)) {
            if (msg.value != amount) revert BadAmount();
            if (amount > maxHype) revert OverCap();
        } else if (token == usdc) {
            if (msg.value != 0) revert BadAmount();
            if (amount > maxUsdc) revert OverCap();
        } else {
            revert UnsupportedToken();
        }

        id = keccak256(abi.encode(msg.sender, payee, token, amount, point, deadline));
        if (locks[id].state != State.None) revert Exists();
        // deadline <= block.timestamp + MAX_WINDOW, so it fits in uint48.
        // forge-lint: disable-next-line(unsafe-typecast)
        locks[id] = Lock(msg.sender, uint48(deadline), State.Locked, payee, token, amount, point);

        if (token != address(0)) {
            uint256 before = IERC20(token).balanceOf(address(this));
            _call(token, abi.encodeCall(IERC20.transferFrom, (msg.sender, address(this), amount)));
            if (IERC20(token).balanceOf(address(this)) - before != amount) revert BadAmount();
        }

        emit Locked(id, msg.sender, payee, token, amount, point, deadline);
    }

    /// @notice Pays the payee, minus the fee, and publishes the secret. Anyone may call it.
    function claim(bytes32 id, uint256 secret) external {
        Lock storage l = locks[id];
        if (l.state != State.Locked) revert NotLocked();
        if (block.timestamp >= l.deadline) revert Expired();
        if (pointOf(secret) != l.point) revert BadSecret();

        l.state = State.Claimed;
        uint256 fee = l.amount * FEE_BPS / 10_000;
        fees[l.token] += fee;
        _send(l.token, l.payee, l.amount - fee);

        emit Claimed(id, secret, fee);
    }

    /// @notice Returns the full amount to the payer after the deadline. Anyone may call it.
    function refund(bytes32 id) external {
        Lock storage l = locks[id];
        if (l.state != State.Locked) revert NotLocked();
        if (block.timestamp < l.deadline) revert NotExpired();

        l.state = State.Refunded;
        _send(l.token, l.payer, l.amount);

        emit Refunded(id);
    }

    /// @notice Sends the fees collected in `token` to the fee recipient. Anyone may call it.
    function sendFees(address token) external {
        uint256 amount = fees[token];
        if (amount == 0) revert BadAmount();
        fees[token] = 0;
        _send(token, feeRecipient, amount);
        emit FeesSent(token, amount);
    }

    /// @notice Address of secret*G, computed with the ecrecover precompile:
    /// recovering with r = G.x, s = secret*G.x and hash 0 yields secret*G.
    function pointOf(uint256 secret) public pure returns (address) {
        if (secret == 0 || secret >= N) revert BadSecret();
        return ecrecover(bytes32(0), 27, bytes32(GX), bytes32(mulmod(secret, GX, N)));
    }

    function _send(address token, address to, uint256 amount) private {
        if (token == address(0)) {
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else {
            _call(token, abi.encodeCall(IERC20.transfer, (to, amount)));
        }
    }

    function _call(address token, bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
