import fs from 'fs';

const content = fs.readFileSync('combined.min.js', 'utf8');

console.log("Searching for '$scope.login' usage...");

let idx = content.indexOf('$scope.login');
if (idx !== -1) {
    console.log(`\nUsage found at ${idx}:`);
    console.log(content.substring(Math.max(0, idx - 500), Math.min(content.length, idx + 5000)));
} else {
    console.log("$scope.login not found.");
}
