#!/bin/sh

ARCH=`uname -m`
if [ $ARCH == "arm64" ]
then
  echo "Warning, this is an M1 machine! Build with buildx"
fi

# Replace <KAIROS_ACCOUNT_ID> with your actual Kairos AWS account ID
KAIROS_ACCOUNT_ID="${KAIROS_ACCOUNT_ID:?Set KAIROS_ACCOUNT_ID environment variable}"

aws ecr get-login-password --region us-east-1 --profile kairos | docker login --username AWS --password-stdin ${KAIROS_ACCOUNT_ID}.dkr.ecr.us-east-1.amazonaws.com
docker tag get_swap_market_data ${KAIROS_ACCOUNT_ID}.dkr.ecr.us-east-1.amazonaws.com/get_swap_market_data:latest
docker push ${KAIROS_ACCOUNT_ID}.dkr.ecr.us-east-1.amazonaws.com/get_swap_market_data:latest
