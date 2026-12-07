"""
On-chain poster: submits forecast data to FixedRatePricingOracle contracts.
Uses KMS-backed EIP-712 signatures for forecast authorization and transaction signing.
"""

import logging
import os
import time
from typing import Optional

from web3 import Web3

from config import (
    AWS_REGION,
    FIXED_RATE_PRICING_ORACLE_ABI,
    RISK_RATE_ORACLE_ABI,
    get_kms_key_id,
)
from output.forecast import OraclePostPayload, RiskRatePostPayload
from monitoring.slack import notify_low_balance
from output.kms_signer import KmsSigner
from rpc import make_web3_with_fallback

# Alert when signer balance drops below this threshold (in ETH)
LOW_BALANCE_THRESHOLD_ETH = float(os.environ.get("LOW_BALANCE_THRESHOLD_ETH", "0.005"))

logger = logging.getLogger(__name__)

MAX_RETRIES = 3
BACKOFF_BASE = 2  # seconds
DEADLINE_SECONDS = 3600  # 1 hour validity window for signatures

# Module-level signer (cached across warm Lambda invocations)
_signer: Optional[KmsSigner] = None

# Rate-limit low-balance Slack alerts (once per 24h)
_last_low_balance_alert: float = 0.0
LOW_BALANCE_ALERT_INTERVAL = 86400  # 24 hours


def _get_signer() -> KmsSigner:
    """Get or create the KMS signer (cached for Lambda warm starts)."""
    global _signer
    if _signer is None:
        kms_key_id = get_kms_key_id()
        if not kms_key_id:
            raise ValueError(
                "No KMS_ORACLE_SIGNER_KEY_ID configured — cannot sign forecasts. "
                "Set via env var or Secrets Manager."
            )
        _signer = KmsSigner(kms_key_id=kms_key_id, region=AWS_REGION)
    return _signer


def post_forecasts(
    payload: OraclePostPayload,
    chain_id: int = 8453,
    network: str = "base",
    dry_run: bool = False,
) -> Optional[str]:
    """
    Post forecasts to the on-chain FixedRatePricingOracle contract.

    Signs the forecast data with KMS (EIP-712), then submits the transaction
    using the KMS key as the gas-paying sender.

    Args:
        payload: The forecast data to post
        chain_id: Target chain ID
        network: Network name for RPC lookup
        dry_run: If True, simulate the transaction without sending

    Returns:
        Transaction hash if successful, None otherwise
    """
    if not payload.oracle_address:
        logger.error(f"No oracle address configured for {payload.rate_name}")
        return None

    if dry_run:
        logger.info(f"Dry run — skipping on-chain post for {payload.rate_name}")
        return "DRY_RUN_SKIPPED"

    signer = _get_signer()
    sender_address = signer.get_ethereum_address()

    w3 = make_web3_with_fallback(network)
    contract = w3.eth.contract(
        address=Web3.to_checksum_address(payload.oracle_address),
        abi=FIXED_RATE_PRICING_ORACLE_ABI,
    )

    for attempt in range(1, MAX_RETRIES + 1):
        try:
            # Query current nonce from contract (fresh each attempt)
            forecast_nonce = contract.functions.forecastNonce().call()
            deadline = int(time.time()) + DEADLINE_SECONDS

            # Sign the forecast data with KMS (EIP-712)
            signature = signer.sign_forecast_update(
                oracle_address=payload.oracle_address,
                chain_id=chain_id,
                nonce=forecast_nonce,
                deadline=deadline,
                tenors=payload.tenors,
                base_rates=payload.base_rates,
                ci_lowers=payload.ci_lowers,
                ci_uppers=payload.ci_uppers,
                std_devs=payload.std_devs,
            )

            # Build transaction with new signature-based postForecasts
            tx_nonce = w3.eth.get_transaction_count(sender_address)
            gas_price = w3.eth.gas_price

            tx = contract.functions.postForecasts(
                payload.tenors,
                payload.base_rates,
                payload.ci_lowers,
                payload.ci_uppers,
                payload.std_devs,
                deadline,
                [signature],
            ).build_transaction(
                {
                    "from": sender_address,
                    "nonce": tx_nonce,
                    "gasPrice": int(gas_price * 1.1),  # 10% buffer
                    "chainId": chain_id,
                }
            )

            estimated_gas = w3.eth.estimate_gas(tx)
            tx["gas"] = int(estimated_gas * 1.2)  # 20% buffer

            logger.info(
                f"  Attempt {attempt}: nonce={tx_nonce}, forecast_nonce={forecast_nonce}, "
                f"deadline={deadline}, gas={tx['gas']}, gasPrice={tx['gasPrice']}"
            )

            # Sign the transaction with KMS
            signed_tx_bytes = signer.sign_transaction(tx, chain_id)
            tx_hash = w3.eth.send_raw_transaction(signed_tx_bytes)

            receipt = w3.eth.wait_for_transaction_receipt(tx_hash, timeout=120)

            if receipt["status"] == 1:
                logger.info(
                    f"  Transaction confirmed: {tx_hash.hex()}, "
                    f"gas used: {receipt['gasUsed']}"
                )

                # Check signer balance after posting (rate-limited alerts)
                _check_balance(w3, sender_address)

                return tx_hash.hex()
            else:
                # Revert may be caused by a stale forecastNonce (race with
                # another poster).  Let the retry loop re-read the nonce.
                logger.warning(
                    f"  Transaction reverted: {tx_hash.hex()} "
                    f"(forecast_nonce was {forecast_nonce})"
                )
                if attempt >= MAX_RETRIES:
                    logger.error(f"All {MAX_RETRIES} attempts reverted for {payload.rate_name}")
                    return None
                # Fall through to backoff + retry

        except Exception as e:
            logger.warning(f"  Attempt {attempt} failed: {e}")
            if attempt >= MAX_RETRIES:
                logger.error(
                    f"All {MAX_RETRIES} attempts failed for {payload.rate_name}"
                )
                return None

        # Backoff before next attempt (shared by revert and exception paths)
        wait_time = BACKOFF_BASE**attempt
        logger.info(f"  Retrying in {wait_time}s...")
        time.sleep(wait_time)

    return None


def post_risk_rates(
    payload: RiskRatePostPayload,
    chain_id: int = 8453,
    network: str = "base",
    dry_run: bool = False,
) -> Optional[str]:
    """
    Post risk rates to the on-chain RiskRateOracle contract.

    Signs the risk rate data with KMS (EIP-712), then submits the transaction.

    Args:
        payload: The risk rate data to post
        chain_id: Target chain ID
        network: Network name for RPC lookup
        dry_run: If True, simulate the transaction without sending

    Returns:
        Transaction hash if successful, None otherwise
    """
    if not payload.oracle_address:
        logger.error(f"No risk oracle address configured for {payload.rate_name}")
        return None

    if dry_run:
        logger.info(f"Dry run — skipping risk rate post for {payload.rate_name}")
        return "DRY_RUN_SKIPPED"

    signer = _get_signer()
    sender_address = signer.get_ethereum_address()

    w3 = make_web3_with_fallback(network)
    contract = w3.eth.contract(
        address=Web3.to_checksum_address(payload.oracle_address),
        abi=RISK_RATE_ORACLE_ABI,
    )

    for attempt in range(1, MAX_RETRIES + 1):
        try:
            forecast_nonce = contract.functions.forecastNonce().call()
            deadline = int(time.time()) + DEADLINE_SECONDS

            signature = signer.sign_risk_rate_update(
                oracle_address=payload.oracle_address,
                chain_id=chain_id,
                nonce=forecast_nonce,
                deadline=deadline,
                tenors=payload.tenors,
                risk_rates=payload.risk_rates,
            )

            tx_nonce = w3.eth.get_transaction_count(sender_address)
            gas_price = w3.eth.gas_price

            tx = contract.functions.postRiskRates(
                payload.tenors,
                payload.risk_rates,
                deadline,
                [signature],
            ).build_transaction(
                {
                    "from": sender_address,
                    "nonce": tx_nonce,
                    "gasPrice": int(gas_price * 1.1),
                    "chainId": chain_id,
                }
            )

            estimated_gas = w3.eth.estimate_gas(tx)
            tx["gas"] = int(estimated_gas * 1.2)

            logger.info(
                f"  Risk rate attempt {attempt}: nonce={tx_nonce}, forecast_nonce={forecast_nonce}, "
                f"deadline={deadline}, gas={tx['gas']}, gasPrice={tx['gasPrice']}"
            )

            signed_tx_bytes = signer.sign_transaction(tx, chain_id)
            tx_hash = w3.eth.send_raw_transaction(signed_tx_bytes)

            receipt = w3.eth.wait_for_transaction_receipt(tx_hash, timeout=120)

            if receipt["status"] == 1:
                logger.info(
                    f"  Risk rate tx confirmed: {tx_hash.hex()}, "
                    f"gas used: {receipt['gasUsed']}"
                )
                return tx_hash.hex()
            else:
                # Revert may be caused by a stale forecastNonce (race).
                logger.warning(
                    f"  Risk rate tx reverted: {tx_hash.hex()} "
                    f"(forecast_nonce was {forecast_nonce})"
                )
                if attempt >= MAX_RETRIES:
                    logger.error(
                        f"All {MAX_RETRIES} risk rate attempts reverted for {payload.rate_name}"
                    )
                    return None

        except Exception as e:
            logger.warning(f"  Risk rate attempt {attempt} failed: {e}")
            if attempt >= MAX_RETRIES:
                logger.error(
                    f"All {MAX_RETRIES} risk rate attempts failed for {payload.rate_name}"
                )
                return None

        # Backoff before next attempt (shared by revert and exception paths)
        wait_time = BACKOFF_BASE**attempt
        logger.info(f"  Retrying in {wait_time}s...")
        time.sleep(wait_time)

    return None


def _check_balance(w3: Web3, sender_address: str) -> None:
    """Check signer balance and alert if low (rate-limited to once per 24h)."""
    global _last_low_balance_alert
    try:
        balance_wei = w3.eth.get_balance(sender_address)
        balance_eth = balance_wei / 1e18
        logger.info(f"  Signer balance: {balance_eth:.6f} ETH")
        if balance_eth < LOW_BALANCE_THRESHOLD_ETH:
            logger.warning(
                f"  LOW BALANCE: {balance_eth:.6f} ETH "
                f"(threshold: {LOW_BALANCE_THRESHOLD_ETH} ETH)"
            )
            now = time.time()
            if now - _last_low_balance_alert >= LOW_BALANCE_ALERT_INTERVAL:
                notify_low_balance(sender_address, balance_eth)
                _last_low_balance_alert = now
    except Exception as e:
        logger.warning(f"  Balance check failed: {e}")
