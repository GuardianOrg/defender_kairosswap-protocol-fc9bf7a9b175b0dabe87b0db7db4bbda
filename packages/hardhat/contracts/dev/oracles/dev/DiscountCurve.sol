// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";

contract DiscountCurve is Ownable2Step {
    uint256 public discountCurveWad;

    event DiscountCurveUpdated(uint256 oldValue, uint256 newValueBps);

    constructor() Ownable(msg.sender) {
        discountCurveWad = 0;
        emit DiscountCurveUpdated(0, 0);
    }

    function setDiscountCurve(uint256 newValueBps) external onlyOwner {
        uint256 oldValue = discountCurveWad;
        discountCurveWad = newValueBps * 1e14;
        emit DiscountCurveUpdated(oldValue, discountCurveWad);
    }
}
