const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// Serve static files
app.use(express.static(path.join(__dirname)));

// ============================================
// CENTRALIZED GAME CONFIGURATION
// All game settings in one place
// ============================================

// Base values (used to calculate derived values)
const BASE_CONFIG = {
    gridSize: 10,
    maxMana: 10000,
    startingMana: 1000,
    startingHealth: 500
};

// Calculate shoot cost: maxMana / (totalCells / 2)
// This ensures at max mana, you can only ever shoot half the grid
const SHOOT_COST = Math.floor(BASE_CONFIG.maxMana / (BASE_CONFIG.gridSize * BASE_CONFIG.gridSize / 2));

// Calculate HP drain per attack: startingHealth / (gridSize * 0.6)
// This means it takes 60% of grid cells being attacked to drain all HP
const HP_DRAIN_PER_ATTACK = Math.floor(BASE_CONFIG.startingHealth / (BASE_CONFIG.gridSize * BASE_CONFIG.gridSize * 0.6));

const GAME_CONFIG = {
    // Grid settings
    grid: {
        size: BASE_CONFIG.gridSize,
        totalCells: BASE_CONFIG.gridSize * BASE_CONFIG.gridSize
    },
    
    // Starting resources
    resources: {
        startingMana: BASE_CONFIG.startingMana,
        maxMana: BASE_CONFIG.maxMana,
        startingHealth: BASE_CONFIG.startingHealth,
        hpDrainPerAttack: HP_DRAIN_PER_ATTACK  // HP lost when any cell is attacked
    },
    
    // Starting units configuration
    startingUnits: {
        capitals: 1,
        generators: 4
    },
    
    // Unit stats
    units: {
        capital: {
            health: 100,
            manaGen: 0,
            color: '#ffd700',       // Gold
            borderColor: '#ffee88',
            icon: '★'
        },
        generator: {
            health: 20,
            manaGen: 37.5,          // Mana per second
            color: '#00ddff',       // Cyan
            borderColor: '#00ffff',
            icon: '⚡'
        },
        builtGenerator: {
            health: 20,
            manaGen: 15,            // Built generators produce less mana
            color: '#9932cc',       // Purple
            borderColor: '#ba55d3',
            icon: '⚙'
        }
    },
    
    // Action costs, delays, and effects
    actions: {
        shoot: {
            cost: SHOOT_COST,       // Calculated: maxMana / (totalCells / 2) = 200
            delay: 6000,            // 6 seconds delay
            damage: 100
        },
        shield: {
            cost: Math.floor(SHOOT_COST * 1.1),               // Mana cost per cell
            delay: 0,               // Instant
            duration: 3000          // 3 seconds
        },
        build: {
            cost: 2500,              // Mana cost per cell
            delay: 5000             // 5 seconds to build
        }
    },
    
    // Visual colors
    colors: {
        attack: '#ff4466',
        shield: '#ffa500',
        build: '#00ff88',
        home: '#00ff88',
        away: '#ff4466'
    }
};

// Log the calculated values for verification
console.log(`Shoot cost calculated: ${SHOOT_COST} mana (max ${Math.floor(BASE_CONFIG.maxMana / SHOOT_COST)} shots at full mana)`);
console.log(`HP drain per attack: ${HP_DRAIN_PER_ATTACK} HP (${Math.ceil(BASE_CONFIG.startingHealth / HP_DRAIN_PER_ATTACK)} attacks to kill)`);

// Legacy references for backward compatibility
const GRID_SIZE = GAME_CONFIG.grid.totalCells;
const STARTING_MANA = GAME_CONFIG.resources.startingMana;
const MAX_MANA = GAME_CONFIG.resources.maxMana;
const STARTING_HEALTH = GAME_CONFIG.resources.startingHealth;

const UNIT_STATS = {
    capital: { health: GAME_CONFIG.units.capital.health, manaGen: GAME_CONFIG.units.capital.manaGen },
    generator: { health: GAME_CONFIG.units.generator.health, manaGen: GAME_CONFIG.units.generator.manaGen }
};

const ACTIONS = {
    shoot: { cost: GAME_CONFIG.actions.shoot.cost, delay: GAME_CONFIG.actions.shoot.delay, damage: GAME_CONFIG.actions.shoot.damage },
    shield: { cost: GAME_CONFIG.actions.shield.cost, delay: GAME_CONFIG.actions.shield.delay, duration: GAME_CONFIG.actions.shield.duration },
    buildGen: { cost: GAME_CONFIG.actions.build.cost, delay: GAME_CONFIG.actions.build.delay, manaGen: GAME_CONFIG.units.builtGenerator.manaGen }
};

// Game state
let players = {};
let gameState = 'waiting'; // 'waiting', 'setup', 'combat', 'ended'
let setupReady = {};

// Helper: Get opponent ID
function getOpponentId(playerId) {
    return Object.keys(players).find(id => id !== playerId);
}

// Helper: Calculate total mana generation rate
function calculateManaRate(player) {
    let rate = 0;
    player.units.forEach(unit => {
        if (unit.type === 'generator' && unit.health > 0) {
            rate += UNIT_STATS.generator.manaGen;
        }
    });
    // Add built generators
    player.builtGenerators.forEach(gen => {
        if (gen.active && gen.health > 0) {
            rate += ACTIONS.buildGen.manaGen;
        }
    });
    return rate;
}

// Mana regeneration loop
setInterval(() => {
    if (gameState !== 'combat') return;
    
    Object.keys(players).forEach(playerId => {
        const player = players[playerId];
        if (!player) return;
        
        const manaRate = calculateManaRate(player);
        player.mana = Math.min(MAX_MANA, player.mana + (manaRate / 10)); // 10 ticks per second
        
        io.to(playerId).emit('manaUpdate', { 
            mana: Math.floor(player.mana), 
            maxMana: MAX_MANA,
            manaRate: manaRate 
        });
    });
}, 100);

// Process pending attacks
setInterval(() => {
    if (gameState !== 'combat') return;
    
    const now = Date.now();
    
    Object.keys(players).forEach(playerId => {
        const player = players[playerId];
        if (!player) return;
        
        const opponentId = getOpponentId(playerId);
        if (!opponentId || !players[opponentId]) return;
        
        // Process attacks that have completed their delay
        player.pendingAttacks = player.pendingAttacks.filter(attack => {
            if (now >= attack.arriveTime) {
                // Attack lands!
                const opponent = players[opponentId];
                const targetUnit = opponent.units.find(u => u.pos === attack.pos && u.health > 0);
                const targetBuiltGen = opponent.builtGenerators.find(g => g.pos === attack.pos && g.active && g.health > 0);
                
                // Check for shield
                const activeShield = opponent.activeShields.find(s => s.pos === attack.pos && now < s.expireTime);
                
                // Only apply effects if NOT blocked by shield
                if (!activeShield) {
                    // Track this cell as attacked (disabled for future building)
                    if (!opponent.attackedCells.includes(attack.pos)) {
                        opponent.attackedCells.push(attack.pos);
                    }
                    
                    // Drain HP from opponent
                    opponent.health -= HP_DRAIN_PER_ATTACK;
                    opponent.health = Math.max(0, opponent.health);
                    
                    // Send HP update to opponent
                    io.to(opponentId).emit('healthUpdate', { 
                        health: opponent.health, 
                        maxHealth: STARTING_HEALTH 
                    });
                    
                    // Check if HP depleted - reveal units to enemy instead of ending game
                    if (opponent.health <= 0 && !opponent.revealed) {
                        opponent.revealed = true;
                        
                        // Get all unit positions to reveal
                        const revealedUnits = [];
                        
                        // Add starting units (capital and generators)
                        opponent.units.forEach(unit => {
                            if (unit.health > 0) {
                                revealedUnits.push({ pos: unit.pos, type: unit.type });
                            }
                        });
                        
                        // Add built generators
                        opponent.builtGenerators.forEach(gen => {
                            if (gen.active && gen.health > 0) {
                                revealedUnits.push({ pos: gen.pos, type: 'builtGenerator' });
                            }
                        });
                        
                        // Notify attacker they can now see enemy units
                        io.to(playerId).emit('enemyRevealed', { 
                            units: revealedUnits,
                            message: 'Enemy HP depleted! Their units are now visible!'
                        });
                        
                        // Notify defender their position is compromised
                        io.to(opponentId).emit('youAreRevealed', {
                            message: 'Your HP is depleted! Enemy can now see your units!'
                        });
                    }
                }
                
                if (activeShield) {
                    // Attack blocked by shield - cell stays usable, no HP drain
                    io.to(playerId).emit('attackResult', { pos: attack.pos, result: 'blocked' });
                    io.to(opponentId).emit('shieldHit', { pos: attack.pos });
                } else if (targetUnit) {
                    targetUnit.health -= ACTIONS.shoot.damage;
                    
                    if (targetUnit.health <= 0) {
                        io.to(playerId).emit('attackResult', { pos: attack.pos, result: 'destroyed', unitType: targetUnit.type });
                        io.to(opponentId).emit('unitDestroyed', { pos: attack.pos, type: targetUnit.type });
                        
                        // Check win condition
                        if (targetUnit.type === 'capital') {
                            gameState = 'ended';
                            io.to(playerId).emit('gameOver', { winner: true, message: 'You destroyed the enemy Capital!' });
                            io.to(opponentId).emit('gameOver', { winner: false, message: 'Your Capital was destroyed!' });
                        }
                    } else {
                        io.to(playerId).emit('attackResult', { pos: attack.pos, result: 'hit' });
                        io.to(opponentId).emit('unitDamaged', { pos: attack.pos, type: targetUnit.type, health: targetUnit.health });
                    }
                    
                    // Notify about attacked cell (for visual + build blocking)
                    io.to(opponentId).emit('cellAttacked', { pos: attack.pos });
                } else if (targetBuiltGen) {
                    targetBuiltGen.health -= ACTIONS.shoot.damage;
                    
                    if (targetBuiltGen.health <= 0) {
                        targetBuiltGen.active = false;
                        io.to(playerId).emit('attackResult', { pos: attack.pos, result: 'destroyed', unitType: 'generator' });
                        io.to(opponentId).emit('unitDestroyed', { pos: attack.pos, type: 'builtGenerator' });
                    } else {
                        io.to(playerId).emit('attackResult', { pos: attack.pos, result: 'hit' });
                        io.to(opponentId).emit('unitDamaged', { pos: attack.pos, type: 'builtGenerator', health: targetBuiltGen.health });
                    }
                    
                    // Notify about attacked cell (for visual + build blocking)
                    io.to(opponentId).emit('cellAttacked', { pos: attack.pos });
                } else {
                    io.to(playerId).emit('attackResult', { pos: attack.pos, result: 'miss' });
                    
                    // Notify about attacked cell (for visual + build blocking)
                    io.to(opponentId).emit('cellAttacked', { pos: attack.pos });
                }
                
                // Remove attack from opponent's incoming
                io.to(opponentId).emit('attackLanded', { pos: attack.pos });
                
                return false; // Remove from pending
            }
            return true; // Keep in pending
        });
    });
}, 50);

// Clean up expired shields
setInterval(() => {
    if (gameState !== 'combat') return;
    
    const now = Date.now();
    Object.keys(players).forEach(playerId => {
        const player = players[playerId];
        if (!player) return;
        
        const expiredShields = player.activeShields.filter(s => now >= s.expireTime);
        player.activeShields = player.activeShields.filter(s => now < s.expireTime);
        
        expiredShields.forEach(shield => {
            io.to(playerId).emit('shieldExpired', { pos: shield.pos });
        });
    });
}, 100);

io.on('connection', (socket) => {
    console.log('Player connected:', socket.id);

    socket.on('joinGame', () => {
        if (Object.keys(players).length >= 2) {
            socket.emit('error', { message: 'Game is full!' });
            return;
        }
        
        players[socket.id] = { 
            units: [],
            builtGenerators: [],
            mana: STARTING_MANA,
            health: STARTING_HEALTH,
            pendingAttacks: [],
            activeShields: [],
            incomingAttacks: [],
            attackedCells: [],  // Cells that have been attacked (disabled for building)
            revealed: false     // True when HP depleted, enemy can see units
        };
        
        const playerNumber = Object.keys(players).length;
        socket.emit('joined', { id: socket.id, playerNumber, config: GAME_CONFIG });
        console.log(`Player ${playerNumber} joined: ${socket.id}`);
        
        if (Object.keys(players).length === 2) {
            gameState = 'setup';
            io.emit('startSetup', { 
                message: `Place your Capital (${GAME_CONFIG.startingUnits.capitals}) and Generators (${GAME_CONFIG.startingUnits.generators})` 
            });
        } else {
            socket.emit('waiting', { message: 'Waiting for opponent...' });
        }
    });

    // Setup Phase: Place units
    socket.on('placeUnits', (units) => {
        if (gameState !== 'setup') return;
        if (!players[socket.id]) return;
        
        // Validate placement
        const capitals = units.filter(u => u.type === 'capital');
        const generators = units.filter(u => u.type === 'generator');
        
        if (capitals.length !== 1 || generators.length !== 4) {
            socket.emit('error', { message: 'Must place exactly 1 Capital and 4 Generators' });
            return;
        }
        
        // Check for duplicate positions
        const positions = units.map(u => u.pos);
        if (new Set(positions).size !== positions.length) {
            socket.emit('error', { message: 'Units cannot overlap!' });
            return;
        }
        
        // Validate positions are within grid
        if (positions.some(p => p < 0 || p >= GRID_SIZE)) {
            socket.emit('error', { message: 'Invalid position!' });
            return;
        }
        
        // Store units with health
        players[socket.id].units = units.map(u => ({
            ...u,
            health: UNIT_STATS[u.type].health
        }));
        
        setupReady[socket.id] = true;
        socket.emit('setupConfirmed', { message: 'Units placed! Waiting for opponent...' });
        
        // Check if both players are ready
        if (Object.keys(setupReady).length === 2) {
            gameState = 'combat';
            io.emit('startCombat', { message: 'COMBAT BEGINS!' });
            
            // Send each player their own grid
            Object.keys(players).forEach(playerId => {
                io.to(playerId).emit('yourUnits', { units: players[playerId].units });
            });
        }
    });

    // Combat: Shoot
    socket.on('shoot', (data) => {
        if (gameState !== 'combat') return;
        const player = players[socket.id];
        if (!player) return;
        
        const { pos } = data;
        
        if (player.mana < ACTIONS.shoot.cost) {
            socket.emit('error', { message: 'Not enough mana!' });
            return;
        }
        
        player.mana -= ACTIONS.shoot.cost;
        
        const arriveTime = Date.now() + ACTIONS.shoot.delay;
        const attack = { pos, arriveTime, launchTime: Date.now() };
        player.pendingAttacks.push(attack);
        
        socket.emit('attackLaunched', { 
            pos, 
            delay: ACTIONS.shoot.delay,
            arriveTime 
        });
        
        // Notify opponent of incoming attack
        const opponentId = getOpponentId(socket.id);
        if (opponentId) {
            io.to(opponentId).emit('incomingAttack', { 
                pos, 
                delay: ACTIONS.shoot.delay,
                arriveTime 
            });
        }
        
        socket.emit('manaUpdate', { mana: Math.floor(player.mana), maxMana: MAX_MANA });
    });

    // Combat: Shield
    socket.on('shield', (data) => {
        if (gameState !== 'combat') return;
        const player = players[socket.id];
        if (!player) return;
        
        const { pos } = data;
        
        if (player.mana < ACTIONS.shield.cost) {
            socket.emit('error', { message: 'Not enough mana!' });
            return;
        }
        
        // Validate position is within grid
        if (pos < 0 || pos >= GRID_SIZE) {
            socket.emit('error', { message: 'Invalid position!' });
            return;
        }
        
        player.mana -= ACTIONS.shield.cost;
        
        const expireTime = Date.now() + ACTIONS.shield.duration;
        player.activeShields.push({ pos, expireTime });
        
        socket.emit('shieldActivated', { pos, duration: ACTIONS.shield.duration, expireTime });
        socket.emit('manaUpdate', { mana: Math.floor(player.mana), maxMana: MAX_MANA });
        
        // Opponent can see shields on their attack view
        const opponentId = getOpponentId(socket.id);
        if (opponentId) {
            io.to(opponentId).emit('opponentShield', { pos, duration: ACTIONS.shield.duration, expireTime });
        }
    });

    // Combat: Build Generator
    socket.on('buildGenerator', (data) => {
        if (gameState !== 'combat') return;
        const player = players[socket.id];
        if (!player) return;
        
        const { pos } = data;
        
        if (player.mana < ACTIONS.buildGen.cost) {
            socket.emit('error', { message: 'Not enough mana!' });
            return;
        }
        
        // Check if position was attacked (disabled for building)
        if (player.attackedCells.includes(pos)) {
            socket.emit('error', { message: 'Cannot build on attacked cell!' });
            return;
        }
        
        // Check if position is occupied
        const occupied = player.units.some(u => u.pos === pos && u.health > 0) ||
                        player.builtGenerators.some(g => g.pos === pos && g.active);
        
        if (occupied) {
            socket.emit('error', { message: 'Position occupied!' });
            return;
        }
        
        player.mana -= ACTIONS.buildGen.cost;
        
        const completeTime = Date.now() + ACTIONS.buildGen.delay;
        const newGen = { pos, completeTime, active: false, health: UNIT_STATS.generator.health };
        player.builtGenerators.push(newGen);
        
        socket.emit('buildingGenerator', { pos, delay: ACTIONS.buildGen.delay, completeTime });
        socket.emit('manaUpdate', { mana: Math.floor(player.mana), maxMana: MAX_MANA });
        
        // Activate after delay
        setTimeout(() => {
            if (players[socket.id] && gameState === 'combat') {
                const gen = player.builtGenerators.find(g => g.pos === pos && g.completeTime === completeTime);
                if (gen) {
                    gen.active = true;
                    io.to(socket.id).emit('generatorBuilt', { pos });
                }
            }
        }, ACTIONS.buildGen.delay);
    });

    socket.on('disconnect', () => {
        console.log('Player disconnected:', socket.id);
        
        if (players[socket.id]) {
            delete players[socket.id];
            delete setupReady[socket.id];
            
            // Notify remaining player
            const remainingPlayer = Object.keys(players)[0];
            if (remainingPlayer) {
                io.to(remainingPlayer).emit('opponentDisconnected', { message: 'Opponent disconnected!' });
            }
            
            // Reset game if in progress
            if (gameState !== 'waiting') {
                gameState = 'waiting';
                setupReady = {};
            }
        }
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`GridGhost-RT running on http://localhost:${PORT}`));
