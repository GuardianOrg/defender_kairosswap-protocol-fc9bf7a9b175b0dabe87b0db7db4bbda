"""Tests for multi-network market configuration."""

import pytest

from config import (
    AAVE_V3_ADDRESSES,
    COMPOUND_V3_ADDRESSES,
    MARKETS,
    MODEL_CONFIG,
    MORPHO_ADDRESSES,
    NETWORK_CONFIGS,
    STAKING_ADDRESSES,
    MarketConfig,
    ProtocolType,
)


class TestNetworkConfigs:
    def test_base_config_exists(self):
        assert "base" in NETWORK_CONFIGS
        assert NETWORK_CONFIGS["base"]["chain_id"] == 8453

    def test_mainnet_config_exists(self):
        assert "mainnet" in NETWORK_CONFIGS
        assert NETWORK_CONFIGS["mainnet"]["chain_id"] == 1

    def test_all_configs_have_required_fields(self):
        for name, config in NETWORK_CONFIGS.items():
            assert "chain_id" in config, f"{name} missing chain_id"
            assert "rpc_key" in config, f"{name} missing rpc_key"
            assert "blocks_per_day" in config, f"{name} missing blocks_per_day"
            assert config["blocks_per_day"] > 0


class TestProtocolType:
    def test_all_protocol_types_defined(self):
        assert ProtocolType.AAVE_V3 == "aave_v3"
        assert ProtocolType.MORPHO == "morpho"
        assert ProtocolType.COMPOUND_V3 == "compound_v3"
        assert ProtocolType.ETH_STAKING == "eth_staking"

    def test_all_markets_have_valid_protocol_type(self):
        for m in MARKETS:
            assert m.protocol_type in ProtocolType.ALL, \
                f"Market {m.rate_name} has unknown protocol_type {m.protocol_type}"


class TestMarketConfig:
    def test_markets_not_empty(self):
        assert len(MARKETS) >= 8  # Aave×2, Morpho×2, Compound×2, ETH staking×2

    def test_all_markets_have_required_fields(self):
        for m in MARKETS:
            assert m.rate_name, f"Market missing rate_name"
            assert m.network in NETWORK_CONFIGS, f"Market {m.rate_name} has unknown network {m.network}"
            assert m.chain_id == NETWORK_CONFIGS[m.network]["chain_id"]
            # defillama_pool_id may be empty for markets not yet configured (e.g. morpho@mainnet)
            assert isinstance(m.defillama_pool_id, str), f"Market {m.rate_name}@{m.network} pool_id not a string"
            assert m.protocol_addresses, f"Market {m.rate_name}@{m.network} missing protocol_addresses"

    def test_aave_market_on_both_networks(self):
        aave = [m for m in MARKETS if m.rate_name == "aave_usdc"]
        networks = {m.network for m in aave}
        assert networks == {"base", "mainnet"}, f"Aave USDC only on {networks}"
        for m in aave:
            assert m.protocol_type == ProtocolType.AAVE_V3
            assert not m.is_morpho
            assert "data_provider" in m.protocol_addresses
            assert "usdc" in m.protocol_addresses

    def test_morpho_market_on_both_networks(self):
        morpho = [m for m in MARKETS if m.rate_name == "morpho_usdc_cbbtc"]
        networks = {m.network for m in morpho}
        assert networks == {"base", "mainnet"}, f"Morpho only on {networks}"
        for m in morpho:
            assert m.protocol_type == ProtocolType.MORPHO
            assert m.is_morpho
            assert "morpho" in m.protocol_addresses
            assert "market_id" in m.protocol_addresses

    def test_compound_market_on_both_networks(self):
        compound = [m for m in MARKETS if m.rate_name == "compound_usdc"]
        networks = {m.network for m in compound}
        assert networks == {"base", "mainnet"}, f"Compound only on {networks}"
        for m in compound:
            assert m.protocol_type == ProtocolType.COMPOUND_V3
            assert not m.is_morpho
            assert "comet_usdc" in m.protocol_addresses

    def test_staking_market_on_both_networks(self):
        staking = [m for m in MARKETS if m.rate_name == "eth_staking"]
        networks = {m.network for m in staking}
        assert networks == {"base", "mainnet"}, f"ETH staking only on {networks}"
        for m in staking:
            assert m.protocol_type == ProtocolType.ETH_STAKING
            assert not m.is_morpho
            assert "lido_steth" in m.protocol_addresses
            # Same pool ID regardless of network (data always from mainnet)
            assert m.defillama_pool_id == "747c1d2a-c668-4682-b9f9-296708a3dd90"

    def test_no_duplicate_markets(self):
        keys = [(m.rate_name, m.network) for m in MARKETS]
        assert len(keys) == len(set(keys)), "Duplicate market entries found"

    def test_protocol_addresses_per_network(self):
        for network in ["base", "mainnet"]:
            assert network in AAVE_V3_ADDRESSES
            aave = AAVE_V3_ADDRESSES[network]
            assert "data_provider" in aave
            assert "usdc" in aave
            # All addresses should be checksummed hex
            for key, addr in aave.items():
                assert addr.startswith("0x"), f"AAVE {network}.{key} not hex"

            assert network in MORPHO_ADDRESSES
            morpho = MORPHO_ADDRESSES[network]
            assert "morpho" in morpho

    def test_compound_addresses(self):
        assert "mainnet" in COMPOUND_V3_ADDRESSES
        c = COMPOUND_V3_ADDRESSES["mainnet"]
        assert "comet_usdc" in c
        assert c["comet_usdc"].startswith("0x")

    def test_staking_addresses(self):
        assert "mainnet" in STAKING_ADDRESSES
        s = STAKING_ADDRESSES["mainnet"]
        assert "lido_steth" in s
        assert s["lido_steth"].startswith("0x")


class TestModelConfig:
    def test_cir_window_days_by_protocol(self):
        assert MODEL_CONFIG.get_cir_window_days(ProtocolType.AAVE_V3) == 180
        assert MODEL_CONFIG.get_cir_window_days(ProtocolType.MORPHO) == 30
        assert MODEL_CONFIG.get_cir_window_days(ProtocolType.COMPOUND_V3) == 90
        assert MODEL_CONFIG.get_cir_window_days(ProtocolType.ETH_STAKING) == 180

    def test_mc_paths_by_protocol(self):
        default_paths = MODEL_CONFIG.mc_num_paths
        assert MODEL_CONFIG.get_mc_num_paths(ProtocolType.AAVE_V3) == default_paths
        assert MODEL_CONFIG.get_mc_num_paths(ProtocolType.MORPHO) == default_paths
        assert MODEL_CONFIG.get_mc_num_paths(ProtocolType.ETH_STAKING) == MODEL_CONFIG.mc_staking_num_paths
