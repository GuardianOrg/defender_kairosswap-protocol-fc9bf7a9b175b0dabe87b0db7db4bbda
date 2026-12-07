// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";

contract ForwardCurve is Ownable2Step {
    uint256 public forwardCurveWad;

    event forwardCurveUpdated(uint256 oldValue, uint256 newValueBps);

    constructor() Ownable(msg.sender) {
        forwardCurveWad = 0;
        emit forwardCurveUpdated(0, 0);
    }

    function setForwardCurve(uint256 newValueBps) external onlyOwner {
        uint256 oldValue = forwardCurveWad;
        forwardCurveWad = newValueBps * 1e14;
        emit forwardCurveUpdated(oldValue, forwardCurveWad);
    }
}
