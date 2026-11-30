// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @title BiloaRegistry
/// @notice Public list of LP agents and their quote endpoints for one BiloaLock. Holds no funds and
/// has no owner; each LP manages only its own entry. Takers rank LPs by their record in that lock,
/// not by this list, and check the list belongs to the lock they use.
contract BiloaRegistry {
    uint256 public constant MAX_ENDPOINT = 256;

    /// @notice The BiloaLock whose LPs this registry lists.
    address public immutable lock;

    mapping(address lp => string) public endpointOf;
    address[] private _lps;
    mapping(address lp => uint256) private _slot; // index + 1, 0 = not listed

    event Registered(address indexed lp, string endpoint);
    event Unregistered(address indexed lp);

    error BadEndpoint();
    error BadLock();
    error NotRegistered();

    constructor(address lock_) {
        if (lock_.code.length == 0) revert BadLock();
        lock = lock_;
    }

    /// @notice Adds the caller or replaces its endpoint.
    function register(string calldata endpoint) external {
        uint256 len = bytes(endpoint).length;
        if (len == 0 || len > MAX_ENDPOINT) revert BadEndpoint();
        if (_slot[msg.sender] == 0) {
            _lps.push(msg.sender);
            _slot[msg.sender] = _lps.length;
        }
        endpointOf[msg.sender] = endpoint;
        emit Registered(msg.sender, endpoint);
    }

    /// @notice Removes the caller.
    function unregister() external {
        uint256 slot = _slot[msg.sender];
        if (slot == 0) revert NotRegistered();
        address last = _lps[_lps.length - 1];
        _lps[slot - 1] = last;
        _slot[last] = slot;
        _lps.pop();
        delete _slot[msg.sender];
        delete endpointOf[msg.sender];
        emit Unregistered(msg.sender);
    }

    function count() external view returns (uint256) {
        return _lps.length;
    }

    /// @notice Up to `limit` LPs from index `start`, with their endpoints.
    function list(uint256 start, uint256 limit)
        external
        view
        returns (address[] memory lps, string[] memory endpoints)
    {
        uint256 total = _lps.length;
        uint256 n = start < total ? total - start : 0;
        if (n > limit) n = limit;
        lps = new address[](n);
        endpoints = new string[](n);
        for (uint256 i; i < n; ++i) {
            lps[i] = _lps[start + i];
            endpoints[i] = endpointOf[lps[i]];
        }
    }
}
