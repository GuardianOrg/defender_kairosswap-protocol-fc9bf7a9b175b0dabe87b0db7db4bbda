#!/usr/bin/env ts-node

/**
 * Test script for the swap market data lambda
 * Run with: npx ts-node test.ts
 */

import { lambdaHandler } from './get_swap_market_data';

async function test() {
  console.log('Testing swap market data lambda...');
  
  try {
    await new Promise((resolve, reject) => {
      lambdaHandler(null, null, (error: any, result: any) => {
        if (error) {
          console.error('Test failed:', error);
          reject(error);
        } else {
          console.log('Test completed successfully:', result);
          resolve(result);
        }
      });
    });
  } catch (error) {
    console.error('Test error:', error);
    process.exit(1);
  }
}

test();
