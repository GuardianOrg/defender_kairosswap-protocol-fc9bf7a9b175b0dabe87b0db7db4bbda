#!/bin/bash

# Test script for different timeframes
# This script tests the lambda with different TIMEFRAME environment variables

set -e

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

echo -e "${BLUE}🧪 Testing Lambda with different timeframes...${NC}"

# Timeframes to test
TIMEFRAMES=("5m" "1h" "1d" "1w" "1mo")

for timeframe in "${TIMEFRAMES[@]}"; do
    echo -e "${YELLOW}🔄 Testing timeframe: ${timeframe}${NC}"
    
    # Set environment variable and run the lambda
    export TIMEFRAME="$timeframe"
    
    # Run the lambda
    if npm run test; then
        echo -e "${GREEN}✅ Timeframe ${timeframe} test passed${NC}"
    else
        echo -e "${RED}❌ Timeframe ${timeframe} test failed${NC}"
        exit 1
    fi
    
    echo ""
done

echo -e "${GREEN}🎉 All timeframe tests passed!${NC}"
echo -e "${BLUE}💡 The lambda is ready for deployment with different timeframes.${NC}"
