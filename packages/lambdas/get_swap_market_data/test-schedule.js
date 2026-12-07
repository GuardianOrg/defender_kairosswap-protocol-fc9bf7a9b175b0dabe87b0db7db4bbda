// Quick test to show when the next executions will be
const now = new Date();
console.log('Current time:', now.toISOString());
console.log('Current minute:', now.getMinutes());

console.log('\nNext 5-minute executions:');
for (let i = 0; i < 5; i++) {
  const next = new Date(now);
  const currentMinute = next.getMinutes();
  const nextMinute = Math.ceil(currentMinute / 5) * 5;
  
  if (nextMinute >= 60) {
    next.setHours(next.getHours() + 1);
    next.setMinutes(0);
  } else {
    next.setMinutes(nextMinute);
  }
  
  next.setSeconds(0);
  next.setMilliseconds(0);
  
  console.log(`  ${i + 1}. ${next.toISOString()} (minute ${next.getMinutes()})`);
  
  // Move to next 5-minute interval
  now.setMinutes(next.getMinutes() + 5);
}
