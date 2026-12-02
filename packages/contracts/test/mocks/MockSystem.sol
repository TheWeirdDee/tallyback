// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { ISystemContract } from "@reactive/src/interfaces/ISystemContract.sol";

/// @dev Test double for the Lasna system contract, etched at 0x8888...8888. Records callback requests.
///      Test-only: real behaviour is verified on live Lasna in the integration phase.
contract MockSystem {
    struct Sub {
        uint256 chainId;
        address target;
        uint256 topic0;
    }

    ISystemContract.CallbackConfiguration_V_1_0[] internal _callbacks;
    Sub[] internal _subs;
    bool public rejectRequests;
    /// @dev Lean mode only emits the request event (like the real system); used for gas measurement.
    bool public lean;
    uint256 public debtOf;

    event CallbackRequest(
        uint256 indexed chainId,
        address indexed sender,
        address indexed recipient,
        uint8 version,
        bytes configuration
    );

    function setReject(bool r) external {
        rejectRequests = r;
    }

    function setLean(bool l) external {
        lean = l;
    }

    function setDebt(uint256 d) external {
        debtOf = d;
    }

    function debt(address) external view returns (uint256) {
        return debtOf;
    }

    function subscribe(uint256 chainId, address target, uint256 topic0, uint256, uint256, uint256) external {
        _subs.push(Sub(chainId, target, topic0));
    }

    function unsubscribe(uint256, address, uint256, uint256, uint256, uint256) external { }

    function requestCallbackV_1_0(ISystemContract.CallbackConfiguration_V_1_0 memory c) external {
        require(!rejectRequests, "request rejected");
        if (!lean) _callbacks.push(c);
        emit CallbackRequest(c.chainId, msg.sender, c.recipient, 0, abi.encode(c));
    }

    function callbackCount() external view returns (uint256) {
        return _callbacks.length;
    }

    function callbackAt(uint256 i)
        external
        view
        returns (ISystemContract.CallbackConfiguration_V_1_0 memory)
    {
        return _callbacks[i];
    }

    function subCount() external view returns (uint256) {
        return _subs.length;
    }

    function subAt(uint256 i) external view returns (Sub memory) {
        return _subs[i];
    }

    receive() external payable { }
}
