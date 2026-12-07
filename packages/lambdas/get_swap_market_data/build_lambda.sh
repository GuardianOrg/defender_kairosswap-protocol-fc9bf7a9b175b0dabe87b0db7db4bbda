#!/bin/sh

ARCH=`uname -m`
if [ $ARCH == "arm64" ]
then
  docker buildx build --platform linux/amd64 -t get_swap_market_data . --load
  exit 0
fi

docker build -t  get_swap_market_data .
