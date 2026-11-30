// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {BiloaLock} from "../src/BiloaLock.sol";
import {BiloaRegistry} from "../src/BiloaRegistry.sol";

contract BiloaRegistryTest is Test {
    uint256 constant FORK_BLOCK = 11_506_000;
    address constant USDC = 0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65;

    BiloaLock lock;
    BiloaRegistry reg;
    address a = makeAddr("a");
    address b = makeAddr("b");
    address c = makeAddr("c");

    event Registered(address indexed lp, string endpoint);
    event Unregistered(address indexed lp);

    function setUp() public {
        vm.createSelectFork("elysium", FORK_BLOCK);
        lock = new BiloaLock(USDC, makeAddr("fee"), 1_000e6, 15 ether);
        reg = new BiloaRegistry(address(lock));
    }

    function test_BoundToLock() public {
        assertEq(reg.lock(), address(lock));
        vm.expectRevert(BiloaRegistry.BadLock.selector);
        new BiloaRegistry(makeAddr("no code"));
    }

    function _reg(address lp, string memory url) internal {
        vm.prank(lp);
        reg.register(url);
    }

    function test_RegisterAndUpdate() public {
        vm.expectEmit(address(reg));
        emit Registered(a, "https://a.example/quote");
        _reg(a, "https://a.example/quote");
        vm.expectEmit(address(reg));
        emit Registered(a, "https://a2.example/quote");
        _reg(a, "https://a2.example/quote");
        assertEq(reg.count(), 1);
        assertEq(reg.endpointOf(a), "https://a2.example/quote");
    }

    function test_EndpointLength() public {
        vm.startPrank(a);
        vm.expectRevert(BiloaRegistry.BadEndpoint.selector);
        reg.register("");
        vm.expectRevert(BiloaRegistry.BadEndpoint.selector);
        reg.register(string(new bytes(257)));
        reg.register(string(new bytes(256)));
        vm.stopPrank();
    }

    function test_UnregisterSwapsLast() public {
        _reg(a, "https://a");
        _reg(b, "https://b");
        _reg(c, "https://c");
        vm.expectEmit(address(reg));
        emit Unregistered(a);
        vm.prank(a);
        reg.unregister();

        (address[] memory lps, string[] memory eps) = reg.list(0, 10);
        assertEq(lps.length, 2);
        assertEq(lps[0], c);
        assertEq(lps[1], b);
        assertEq(eps[0], "https://c");
        assertEq(eps[1], "https://b");
        assertEq(reg.endpointOf(a), "");

        vm.prank(c);
        reg.unregister();
        vm.prank(b);
        reg.unregister();
        assertEq(reg.count(), 0);

        _reg(a, "https://a3");
        (lps,) = reg.list(0, 10);
        assertEq(lps.length, 1);
        assertEq(lps[0], a);
    }

    function test_UnregisterUnknownReverts() public {
        vm.prank(a);
        vm.expectRevert(BiloaRegistry.NotRegistered.selector);
        reg.unregister();
    }

    function test_ListPages() public {
        _reg(a, "https://a");
        _reg(b, "https://b");
        _reg(c, "https://c");
        (address[] memory lps,) = reg.list(1, 1);
        assertEq(lps.length, 1);
        assertEq(lps[0], b);
        (lps,) = reg.list(2, type(uint256).max);
        assertEq(lps.length, 1);
        assertEq(lps[0], c);
        (lps,) = reg.list(3, 5);
        assertEq(lps.length, 0);
        (lps,) = reg.list(type(uint256).max, type(uint256).max);
        assertEq(lps.length, 0);
    }

    function testFuzz_ListStaysConsistent(uint8[16] memory ops) public {
        address[4] memory who = [a, b, c, makeAddr("d")];
        for (uint256 i; i < ops.length; ++i) {
            address lp = who[ops[i] % 4];
            bool listed_ = bytes(reg.endpointOf(lp)).length != 0;
            if (ops[i] & 4 == 0) {
                vm.prank(lp);
                reg.register(string.concat("https://", vm.toString(lp), "/", vm.toString(i)));
            } else if (listed_) {
                vm.prank(lp);
                reg.unregister();
            }
        }
        (address[] memory lps, string[] memory eps) = reg.list(0, 10);
        for (uint256 j; j < lps.length; ++j) {
            assertEq(eps[j], reg.endpointOf(lps[j]));
            assertTrue(bytes(eps[j]).length != 0);
        }
        uint256 listed;
        for (uint256 k; k < 4; ++k) {
            bool has = bytes(reg.endpointOf(who[k])).length != 0;
            if (has) ++listed;
            uint256 seen;
            for (uint256 j; j < lps.length; ++j) {
                if (lps[j] == who[k]) ++seen;
            }
            assertEq(seen, has ? 1 : 0);
        }
        assertEq(lps.length, listed);
        assertEq(reg.count(), listed);
    }
}
