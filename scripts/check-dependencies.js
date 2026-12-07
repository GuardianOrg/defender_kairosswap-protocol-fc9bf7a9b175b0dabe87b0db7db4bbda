#!/usr/bin/env node

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// List of packages to check for
const packagesToCheck = [
  'angulartics2',
  '@ctrl/deluge',
  '@ctrl/golang-template',
  '@ctrl/magnet-link',
  '@ctrl/ngx-codemirror',
  '@ctrl/ngx-csv',
  '@ctrl/ngx-emoji-mart',
  '@ctrl/ngx-rightclick',
  '@ctrl/qbittorrent',
  '@ctrl/react-adsense',
  '@ctrl/shared-torrent',
  '@ctrl/tinycolor',
  '@ctrl/torrent-file',
  '@ctrl/transmission',
  '@ctrl/ts-base32',
  'encounter-playground',
  'json-rules-engine-simplified',
  'koa2-swagger-ui',
  '@nativescript-community/gesturehandler',
  '@nativescript-community/sentry',
  '@nativescript-community/text',
  '@nativescript-community/ui-collectionview',
  '@nativescript-community/ui-drawer',
  '@nativescript-community/ui-image',
  '@nativescript-community/ui-material-bottomsheet',
  '@nativescript-community/ui-material-core',
  '@nativescript-community/ui-material-core-tabs',
  'ngx-color',
  'ngx-toastr',
  'ngx-trend',
  'react-complaint-image',
  'react-jsonschema-form-conditionals',
  'react-jsonschema-form-extras',
  'rxnt-authentication',
  'rxnt-healthchecks-nestjs',
  'rxnt-kue',
  'swc-plugin-component-annotate',
  'ts-gaussian',
  '@crowdstrike/commitlint',
  '@crowdstrike/falcon-shoelace',
  '@crowdstrike/foundry-js',
  '@crowdstrike/glide-core',
  '@crowdstrike/logscale-dashboard',
  '@crowdstrike/logscale-file-editor',
  '@crowdstrike/logscale-parser-edit',
  '@crowdstrike/logscale-search',
  '@crowdstrike/tailwind-toucan-base'
];

// Function to check if yarn is available
function isYarnAvailable() {
  try {
    execSync('yarn --version', { stdio: 'ignore' });
    return true;
  } catch (error) {
    return false;
  }
}

// Function to check if npm is available
function isNpmAvailable() {
  try {
    execSync('npm --version', { stdio: 'ignore' });
    return true;
  } catch (error) {
    return false;
  }
}

// Function to get dependency tree using yarn
function getYarnDependencyTree() {
  try {
    const output = execSync('yarn list --depth=0 --json', { 
      encoding: 'utf8',
      cwd: process.cwd()
    });
    
    // Also get the full tree for sub-dependencies
    const fullTree = execSync('yarn list --json', { 
      encoding: 'utf8',
      cwd: process.cwd()
    });
    
    return { direct: output, full: fullTree };
  } catch (error) {
    console.error('Error getting yarn dependency tree:', error.message);
    return null;
  }
}

// Function to get dependency tree using npm
function getNpmDependencyTree() {
  try {
    const output = execSync('npm list --depth=0 --json', { 
      encoding: 'utf8',
      cwd: process.cwd()
    });
    
    // Also get the full tree for sub-dependencies
    const fullTree = execSync('npm list --json', { 
      encoding: 'utf8',
      cwd: process.cwd()
    });
    
    return { direct: output, full: fullTree };
  } catch (error) {
    console.error('Error getting npm dependency tree:', error.message);
    return null;
  }
}

// Function to parse dependency tree and find packages
function findPackagesInTree(treeData, packagesToFind) {
  const found = {};
  
  function searchInDependencies(deps, parentPath = '') {
    if (!deps) return;
    
    for (const [packageName, packageInfo] of Object.entries(deps)) {
      const fullPath = parentPath ? `${parentPath} -> ${packageName}` : packageName;
      
      // Check if this package is in our list
      if (packagesToFind.includes(packageName)) {
        if (!found[packageName]) {
          found[packageName] = [];
        }
        found[packageName].push({
          version: packageInfo.version || 'unknown',
          path: fullPath,
          isDirect: parentPath === ''
        });
      }
      
      // Recursively search in dependencies
      if (packageInfo.dependencies) {
        searchInDependencies(packageInfo.dependencies, fullPath);
      }
    }
  }
  
  if (treeData.dependencies) {
    searchInDependencies(treeData.dependencies);
  }
  
  return found;
}

// Function to check packages in workspace
function checkWorkspacePackages() {
  const workspacePackages = [];
  
  // Check if this is a yarn workspace
  const packageJsonPath = path.join(process.cwd(), 'package.json');
  if (fs.existsSync(packageJsonPath)) {
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    if (packageJson.workspaces) {
      const workspaceDir = path.join(process.cwd(), 'packages');
      if (fs.existsSync(workspaceDir)) {
        const packages = fs.readdirSync(workspaceDir, { withFileTypes: true })
          .filter(dirent => dirent.isDirectory())
          .map(dirent => path.join(workspaceDir, dirent.name, 'package.json'))
          .filter(pkgPath => fs.existsSync(pkgPath));
        
        workspacePackages.push(...packages);
      }
    }
  }
  
  return workspacePackages;
}

// Main function
function main() {
  console.log('🔍 Checking for specified packages in dependency tree...\n');
  
  let treeData = null;
  let packageManager = '';
  
  // Try yarn first, then npm
  if (isYarnAvailable()) {
    console.log('Using Yarn to analyze dependencies...');
    packageManager = 'yarn';
    treeData = getYarnDependencyTree();
  } else if (isNpmAvailable()) {
    console.log('Using npm to analyze dependencies...');
    packageManager = 'npm';
    treeData = getNpmDependencyTree();
  } else {
    console.error('❌ Neither yarn nor npm is available!');
    process.exit(1);
  }
  
  if (!treeData) {
    console.error('❌ Failed to get dependency tree!');
    process.exit(1);
  }
  
  // Parse the dependency tree
  let parsedTree;
  try {
    // For yarn, we need to parse multiple JSON objects
    if (packageManager === 'yarn') {
      const lines = treeData.full.split('\n').filter(line => line.trim());
      const trees = lines.map(line => JSON.parse(line));
      parsedTree = { dependencies: {} };
      
      // Merge all trees
      trees.forEach(tree => {
        if (tree.type === 'tree' && tree.data) {
          Object.assign(parsedTree.dependencies, tree.data.trees || {});
        }
      });
    } else {
      parsedTree = JSON.parse(treeData.full);
    }
  } catch (error) {
    console.error('❌ Error parsing dependency tree:', error.message);
    process.exit(1);
  }
  
  // Find packages
  const foundPackages = findPackagesInTree(parsedTree, packagesToCheck);
  
  // Check workspace packages
  const workspacePackages = checkWorkspacePackages();
  if (workspacePackages.length > 0) {
    console.log('📦 Checking workspace packages...\n');
    
    workspacePackages.forEach(pkgPath => {
      const pkgJson = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const pkgName = pkgJson.name;
      console.log(`\n📁 Workspace package: ${pkgName}`);
      
      // Check direct dependencies
      const allDeps = { ...pkgJson.dependencies, ...pkgJson.devDependencies };
      const foundInWorkspace = {};
      
      packagesToCheck.forEach(pkg => {
        if (allDeps && allDeps[pkg]) {
          if (!foundInWorkspace[pkg]) {
            foundInWorkspace[pkg] = [];
          }
          foundInWorkspace[pkg].push({
            version: allDeps[pkg],
            path: `${pkgName} (direct)`,
            isDirect: true
          });
        }
      });
      
      // Display found packages in this workspace
      Object.entries(foundInWorkspace).forEach(([pkg, instances]) => {
        instances.forEach(instance => {
          console.log(`  ✅ ${pkg}@${instance.version} (${instance.path})`);
        });
      });
    });
  }
  
  // Display results
  console.log('\n📊 Dependency Analysis Results:\n');
  
  if (Object.keys(foundPackages).length === 0) {
    console.log('❌ None of the specified packages were found in the dependency tree.');
  } else {
    Object.entries(foundPackages).forEach(([packageName, instances]) => {
      console.log(`\n📦 ${packageName}:`);
      instances.forEach(instance => {
        const directFlag = instance.isDirect ? ' (DIRECT)' : ' (sub-dependency)';
        console.log(`  ✅ Version: ${instance.version}${directFlag}`);
        console.log(`     Path: ${instance.path}`);
      });
    });
  }
  
  // Summary
  const totalFound = Object.keys(foundPackages).length;
  const totalRequested = packagesToCheck.length;
  
  console.log(`\n📈 Summary:`);
  console.log(`   Found: ${totalFound}/${totalRequested} packages`);
  console.log(`   Package manager: ${packageManager}`);
  
  if (totalFound > 0) {
    console.log(`\n🎯 Found packages:`);
    Object.keys(foundPackages).forEach(pkg => {
      console.log(`   - ${pkg}`);
    });
  }
  
  if (totalFound < totalRequested) {
    const notFound = packagesToCheck.filter(pkg => !foundPackages[pkg]);
    console.log(`\n❌ Not found packages:`);
    notFound.forEach(pkg => {
      console.log(`   - ${pkg}`);
    });
  }
}

// Run the script
if (require.main === module) {
  main();
}

module.exports = { main, packagesToCheck };
