import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import { fileURLToPath } from 'url';
import { createDeck, GamePhase, GameState, Player, Card } from './src/lib/poker.ts';
import PokerSolverPkg from 'pokersolver';
import { initializeApp } from 'firebase/app';
import { getFirestore, doc, setDoc } from 'firebase/firestore';
import fs from 'fs';

const firebaseConfig = JSON.parse(fs.readFileSync('./firebase-applet-config.json', 'utf-8'));
const firebaseApp = initializeApp(firebaseConfig);
const db = getFirestore(firebaseApp, firebaseConfig.firestoreDatabaseId);

const PokerSolver = (PokerSolverPkg as any).Hand ? PokerSolverPkg : (PokerSolverPkg as any).default;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: {
    origin: '*',
  },
});

const PORT = 3000;

// Game State Storage
const rooms = new Map<string, GameState>();
const playerSockets = new Map<string, string>(); // socketId -> roomId

const TURN_TIME_LIMIT = 45; // 45 seconds

function getInitialGameState(roomId: string): GameState {
  return {
    roomId,
    hostId: '',
    players: [],
    seats: Array(8).fill(null),
    communityCards: [],
    pot: 0,
    currentBet: 0,
    minRaise: 20,
    activePlayerId: null,
    phase: 'waiting',
    dealerIndex: 0,
    smallBlind: 10,
    bigBlind: 20,
    turnTimer: TURN_TIME_LIMIT,
    turnEndTime: Date.now() + TURN_TIME_LIMIT * 1000,
  };
}

// Timer management
const turnTimers = new Map<string, NodeJS.Timeout>();

async function syncToFirestore(game: GameState) {
  try {
    const roomRef = doc(db, 'rooms', game.roomId);
    // Remove functions or non-serializable data if any (though GameState should be clean)
    await setDoc(roomRef, JSON.parse(JSON.stringify(game)));
  } catch (error) {
    console.error('Error syncing to Firestore:', error);
  }
}

// Global interval to update turn timers every second
setInterval(() => {
  rooms.forEach((game, roomId) => {
    if (game.phase !== 'waiting' && game.phase !== 'showdown' && game.activePlayerId) {
      const now = Date.now();
      const remaining = Math.max(0, Math.round((game.turnEndTime - now) / 1000));
      if (remaining !== game.turnTimer) {
        game.turnTimer = remaining;
        io.to(roomId).emit('game-state', game);
        syncToFirestore(game);
      }
    }
  });
}, 1000);

function startTurnTimer(game: GameState) {
  if (turnTimers.has(game.roomId)) {
    clearTimeout(turnTimers.get(game.roomId)!);
  }

  game.turnTimer = TURN_TIME_LIMIT;
  game.turnEndTime = Date.now() + TURN_TIME_LIMIT * 1000;

  const timer = setTimeout(() => {
    if (game.activePlayerId) {
      const player = game.players.find(p => p.id === game.activePlayerId);
      if (player && !player.isFolded && !player.isAllIn) {
        // Auto-action: Check if possible, otherwise Fold
        const callAmount = game.currentBet - player.bet;
        const type = callAmount === 0 ? 'check' : 'fold';
        processAction(game, player.id, type);
        io.to(game.roomId).emit('game-state', game);
        syncToFirestore(game);
      }
    }
  }, TURN_TIME_LIMIT * 1000);

  turnTimers.set(game.roomId, timer);
}

function startNewHand(game: GameState) {
  const deck = createDeck();
  game.phase = 'pre-flop';
  game.communityCards = [];
  game.pot = 0;
  game.currentBet = game.bigBlind;
  game.minRaise = game.bigBlind;
  game.winners = undefined;

  // Set waiting players to active
  game.players.forEach(p => {
    if (p.status === 'waiting' && p.chips > 0) {
      p.status = 'active';
    }
    
    if (p.status === 'active' && p.chips > 0) {
      p.totalHands++;
      p.cards = [deck.pop()!, deck.pop()!];
      p.bet = 0;
      p.isFolded = false;
      p.isAllIn = false;
      p.isSmallBlind = false;
      p.isBigBlind = false;
      p.isDealer = false;
      p.hasActed = false;
    } else {
      p.cards = [];
      p.bet = 0;
      p.isFolded = true; // Effectively folded if not in hand
    }
  });

  // Set Dealer, SB, BB
  const seatedPlayers = game.seats.map(id => game.players.find(p => p.id === id)).filter(p => p && p.status !== 'disconnected');
  const playersWithChips = seatedPlayers.filter(p => p && p.chips > 0) as Player[];
  
  if (playersWithChips.length < 2) {
    game.phase = 'waiting';
    return;
  }

  // Find next dealer
  let nextDealerIndex = (game.dealerIndex + 1) % game.seats.length;
  while (game.seats[nextDealerIndex] === null || !game.players.find(p => p.id === game.seats[nextDealerIndex] && p.chips > 0)) {
    nextDealerIndex = (nextDealerIndex + 1) % game.seats.length;
  }
  game.dealerIndex = nextDealerIndex;
  const dealerId = game.seats[game.dealerIndex];
  const dealerPlayer = game.players.find(p => p.id === dealerId)!;
  dealerPlayer.isDealer = true;

  // Find SB and BB
  const getNextActiveSeat = (startIndex: number) => {
    let idx = (startIndex + 1) % game.seats.length;
    while (game.seats[idx] === null || !game.players.find(p => p.id === game.seats[idx] && p.chips > 0)) {
      idx = (idx + 1) % game.seats.length;
    }
    return idx;
  };

  const sbSeat = getNextActiveSeat(game.dealerIndex);
  const sbPlayer = game.players.find(p => p.id === game.seats[sbSeat])!;
  sbPlayer.isSmallBlind = true;
  const sbAmount = Math.min(sbPlayer.chips, game.smallBlind);
  sbPlayer.chips -= sbAmount;
  sbPlayer.bet = sbAmount;
  game.pot += sbAmount;

  const bbSeat = getNextActiveSeat(sbSeat);
  const bbPlayer = game.players.find(p => p.id === game.seats[bbSeat])!;
  bbPlayer.isBigBlind = true;
  const bbAmount = Math.min(bbPlayer.chips, game.bigBlind);
  bbPlayer.chips -= bbAmount;
  bbPlayer.bet = bbAmount;
  game.pot += bbAmount;

  const firstActorSeat = getNextActiveSeat(bbSeat);
  game.activePlayerId = game.seats[firstActorSeat];
  startTurnTimer(game);
}

function nextPhase(game: GameState) {
  // Collect bets into pot
  game.players.forEach(p => {
    game.pot += p.bet;
    p.bet = 0;
    p.hasActed = false;
  });
  game.currentBet = 0;

  const deck = createDeck().filter(c => 
    !game.communityCards.some(cc => cc.rank === c.rank && cc.suit === c.suit) &&
    !game.players.some(p => p.cards.some(pc => pc.rank === c.rank && pc.suit === c.suit))
  );

  switch (game.phase) {
    case 'pre-flop':
      game.phase = 'flop';
      game.communityCards = [deck.pop()!, deck.pop()!, deck.pop()!];
      break;
    case 'flop':
      game.phase = 'turn';
      game.communityCards.push(deck.pop()!);
      break;
    case 'turn':
      game.phase = 'river';
      game.communityCards.push(deck.pop()!);
      break;
    case 'river':
      game.phase = 'showdown';
      evaluateWinners(game);
      return;
  }

  // Check if round is over immediately (e.g. everyone all-in)
  const activePlayers = game.players.filter(p => !p.isFolded && !p.isAllIn && p.status === 'active');
  if (activePlayers.length <= 1) {
    // If only one player left or everyone else all-in, skip to showdown
    while (game.phase !== 'showdown') {
      if (game.phase === 'flop') {
        game.phase = 'turn';
        game.communityCards.push(deck.pop()!);
      } else if (game.phase === 'turn') {
        game.phase = 'river';
        game.communityCards.push(deck.pop()!);
      } else if (game.phase === 'river') {
        game.phase = 'showdown';
      }
    }
    evaluateWinners(game);
  } else {
    // Find first active player after dealer using seat index
    let nextSeatIndex = (game.dealerIndex + 1) % game.seats.length;
    while (game.seats[nextSeatIndex] === null || !game.players.find(p => p.id === game.seats[nextSeatIndex] && !p.isFolded && !p.isAllIn && p.status === 'active')) {
      nextSeatIndex = (nextSeatIndex + 1) % game.seats.length;
    }
    game.activePlayerId = game.seats[nextSeatIndex];
    startTurnTimer(game);
  }
}

function endHand(game: GameState, delay: number = 5000) {
  if (turnTimers.has(game.roomId)) {
    clearTimeout(turnTimers.get(game.roomId)!);
  }
  game.activePlayerId = null;

  setTimeout(() => {
    const activePlayers = game.players.filter(p => p.status === 'active' && p.chips > 0);
    if (activePlayers.length >= 2) {
      startNewHand(game);
      io.to(game.roomId).emit('game-state', game);
      syncToFirestore(game);
      if (game.phase !== 'waiting') handleBotTurn(game);
    } else {
      game.phase = 'waiting';
      io.to(game.roomId).emit('game-state', game);
      syncToFirestore(game);
    }
  }, delay);
}

function evaluateWinners(game: GameState) {
  if (turnTimers.has(game.roomId)) {
    clearTimeout(turnTimers.get(game.roomId)!);
  }
  game.activePlayerId = null;
  const activePlayers = game.players.filter(p => !p.isFolded);
  const community = game.communityCards.map(c => `${c.rank === '10' ? 'T' : c.rank}${c.suit[0]}`);
  
  const hands = activePlayers.map(p => {
    const playerCards = p.cards.map(c => `${c.rank === '10' ? 'T' : c.rank}${c.suit[0]}`);
    return PokerSolver.Hand.solve([...playerCards, ...community]);
  });

  const winningHands = PokerSolver.Hand.winners(hands);
  const winningPlayers = activePlayers.filter((p, i) => winningHands.includes(hands[i]));
  winningPlayers.forEach(p => p.wins++);

  const winAmount = Math.floor(game.pot / winningPlayers.length);
  game.winners = winningPlayers.map((p, i) => {
    p.chips += winAmount;
    const hand = winningHands.find(h => h.toString() === hands[activePlayers.indexOf(p)].toString());
    return {
      playerId: p.id,
      playerName: p.name,
      handName: p.showHandPreference ? hand.descr : 'Hidden Hand',
      amount: winAmount,
      cards: p.showHandPreference ? p.cards : []
    };
  });

  endHand(game, 5000);
}

function getHandStrength(bot: Player, communityCards: Card[], phase: GamePhase): { score: number, isDraw: boolean } {
  const community = communityCards.map(c => `${c.rank === '10' ? 'T' : c.rank}${c.suit[0]}`);
  const playerCards = bot.cards.map(c => `${c.rank === '10' ? 'T' : c.rank}${c.suit[0]}`);

  if (phase === 'pre-flop') {
    const r1 = bot.cards[0].rank;
    const r2 = bot.cards[1].rank;
    const ranks = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
    const v1 = ranks.indexOf(r1);
    const v2 = ranks.indexOf(r2);
    
    let score = (v1 + v2) / 24;
    if (r1 === r2) score += 0.5;
    if (bot.cards[0].suit === bot.cards[1].suit) score += 0.1;
    if (Math.abs(v1 - v2) === 1) score += 0.05;
    return { score: Math.min(1, score), isDraw: false };
  }

  try {
    const hand = PokerSolver.Hand.solve([...playerCards, ...community]);
    const rankMap: { [key: string]: number } = {
      'High Card': 0.1,
      'Pair': 0.3,
      'Two Pair': 0.5,
      'Three of a Kind': 0.7,
      'Straight': 0.8,
      'Flush': 0.85,
      'Full House': 0.9,
      'Four of a Kind': 0.95,
      'Straight Flush': 1.0,
    };

    // Detect draws (4 cards of same suit or 4 cards in sequence)
    let isDraw = false;
    const allCards = [...bot.cards, ...communityCards];
    const suits = ['hearts', 'diamonds', 'clubs', 'spades'];
    for (const suit of suits) {
      if (allCards.filter(c => c.suit === suit).length === 4) isDraw = true;
    }
    
    const ranks = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
    const uniqueRanks = Array.from(new Set(allCards.map(c => ranks.indexOf(c.rank)))).sort((a, b) => a - b);
    for (let i = 0; i <= uniqueRanks.length - 4; i++) {
      if (uniqueRanks[i+3] - uniqueRanks[i] === 3 || uniqueRanks[i+3] - uniqueRanks[i] === 4) {
        isDraw = true;
      }
    }

    return { score: rankMap[hand.name] || 0.1, isDraw };
  } catch (e) {
    return { score: 0.1, isDraw: false };
  }
}

function handleBotTurn(game: GameState) {
  if (game.phase === 'waiting' || game.phase === 'showdown') return;
  const bot = game.players.find(p => p.id === game.activePlayerId);
  if (!bot || !bot.isBot || bot.isFolded || bot.isAllIn) return;

  setTimeout(() => {
    const callAmount = game.currentBet - bot.bet;
    const potSize = game.pot + game.players.reduce((sum, p) => sum + p.bet, 0);
    const potOdds = callAmount / (potSize + callAmount);
    const { score: handStrength, isDraw } = getHandStrength(bot, game.communityCards, game.phase);
    
    // Opponent Tendencies (Table Image)
    const opponents = game.players.filter(p => p.id !== bot.id && !p.isFolded && p.status === 'active');
    const maxOpponentAggression = opponents.length > 0 ? Math.max(...opponents.map(p => p.aggressionScore)) : 0.5;

    // Semi-bluffing: Raise with draws if opponents aren't too aggressive
    const shouldSemiBluff = isDraw && maxOpponentAggression < 0.7 && Math.random() < 0.3;
    
    // Randomness / Bluffing factor
    const bluffFactor = Math.random() * 0.15;
    const effectiveStrength = handStrength + bluffFactor + (shouldSemiBluff ? 0.3 : 0);

    let type = 'check';
    let amount = 0;

    if (callAmount === 0) {
      if (effectiveStrength > 0.8) {
        // Strong hand: Value bet
        type = 'raise';
        amount = game.currentBet + Math.floor(potSize * (0.5 + Math.random() * 0.5));
      } else if (effectiveStrength > 0.5) {
        // Medium hand: Pot control (Check or small bet)
        if (Math.random() < 0.3) {
          type = 'raise';
          amount = game.currentBet + Math.floor(potSize * 0.3);
        } else {
          type = 'check';
        }
      } else {
        // Weak hand: Check or rare bluff
        if (effectiveStrength > 0.3 && Math.random() < 0.05) {
          type = 'raise';
          amount = game.currentBet + Math.floor(potSize * 0.5);
        } else {
          type = 'check';
        }
      }
    } else {
      // Must call or fold
      const riskTolerance = 1.2 - maxOpponentAggression; // Be more cautious against aggressive players
      
      if (effectiveStrength > potOdds * riskTolerance || effectiveStrength > 0.7) {
        if (effectiveStrength > 0.85 && Math.random() < 0.4) {
          // Very strong: Raise for value
          type = 'raise';
          amount = game.currentBet + Math.floor(potSize * 0.6);
        } else {
          // Good enough: Call
          type = 'call';
        }
      } else if (effectiveStrength > potOdds * 0.8 || (isDraw && potOdds < 0.3)) {
        // Marginal call or chasing draw with good odds
        type = 'call';
      } else {
        type = 'fold';
      }
    }

    // Ensure raise amount is valid
    if (type === 'raise') {
      const minRaise = game.currentBet + game.bigBlind;
      if (amount < minRaise) amount = minRaise;
      if (amount > bot.chips + bot.bet) amount = bot.chips + bot.bet;
    }

    processAction(game, bot.id, type, amount);
    io.to(game.roomId).emit('game-state', game);
    syncToFirestore(game);
  }, 1000 + Math.random() * 2000);
}

function processAction(game: GameState, playerId: string, type: string, amount?: number) {
  if (turnTimers.has(game.roomId)) {
    clearTimeout(turnTimers.get(game.roomId)!);
  }

  const player = game.players.find(p => p.id === playerId)!;
  game.lastAction = { playerId, type, amount };
  player.hasActed = true;

  // Update aggression score
  if (type === 'raise') {
    player.aggressionScore = Math.min(1, player.aggressionScore + 0.05);
  } else if (type === 'fold') {
    player.aggressionScore = Math.max(0, player.aggressionScore - 0.01);
  } else if (type === 'call') {
    player.aggressionScore = Math.max(0, player.aggressionScore - 0.005);
  }

  if (type === 'fold') {
    player.isFolded = true;
  } else if (type === 'call') {
    const callAmount = game.currentBet - player.bet;
    const actualAmount = Math.min(player.chips, callAmount);
    player.chips -= actualAmount;
    player.bet += actualAmount;
    if (player.chips === 0) player.isAllIn = true;
  } else if (type === 'check') {
    // No change
  } else if (type === 'raise') {
    const raiseTo = amount || (game.currentBet + game.bigBlind);
    const addedBet = raiseTo - player.bet;
    player.chips -= addedBet;
    player.bet = raiseTo;
    game.currentBet = raiseTo;
    if (player.chips === 0) player.isAllIn = true;
    
    // Everyone else must act again after a raise
    game.players.forEach(p => {
      if (p.id !== playerId) p.hasActed = false;
    });
  }

  // Check if round is over
  const activePlayers = game.players.filter(p => !p.isFolded && p.status === 'active');
  const allBetsEqual = activePlayers.every(p => p.bet === game.currentBet || p.isAllIn);
  const everyoneActed = activePlayers.every(p => p.hasActed || p.isAllIn);

  if (activePlayers.length === 1) {
    const winner = activePlayers[0];
    winner.wins++;
    winner.chips += game.pot + game.players.reduce((sum, p) => sum + p.bet, 0);
    game.winners = [{ 
      playerId: winner.id, 
      playerName: winner.name,
      handName: 'Everyone Folded', 
      amount: game.pot, 
      cards: winner.showHandPreference ? winner.cards : [] 
    }];
    game.phase = 'showdown';
    endHand(game, 3000);
  } else if (allBetsEqual && everyoneActed) {
    nextPhase(game);
    if (game.phase !== 'showdown') handleBotTurn(game);
  } else {
    let currentSeatIndex = game.seats.indexOf(player.id);
    let nextSeatIndex = (currentSeatIndex + 1) % game.seats.length;
    while (game.seats[nextSeatIndex] === null || !game.players.find(p => p.id === game.seats[nextSeatIndex] && !p.isFolded && !p.isAllIn && p.status === 'active')) {
      nextSeatIndex = (nextSeatIndex + 1) % game.seats.length;
    }
    game.activePlayerId = game.seats[nextSeatIndex];
    handleBotTurn(game);
  }
}

io.on('connection', (socket) => {
  console.log('User connected:', socket.id);

  socket.on('join-room', ({ roomId, name, buyIn, spectate }) => {
    socket.join(roomId);
    playerSockets.set(socket.id, roomId);

    let game = rooms.get(roomId);
    if (!game) {
      game = getInitialGameState(roomId);
      rooms.set(roomId, game);
    }

    if (game.players.length === 0) {
      game.hostId = socket.id;
    }

    const player: Player = {
      id: socket.id,
      name: name || `Player ${game.players.length + 1}`,
      chips: buyIn || 1000,
      bet: 0,
      cards: [],
      isFolded: false,
      isAllIn: false,
      isDealer: false,
      isSmallBlind: false,
      isBigBlind: false,
      isBot: false,
      status: game.phase === 'waiting' ? 'active' : 'waiting',
      showHandPreference: false,
      totalHands: 0,
      wins: 0,
      aggressionScore: 0.2,
    };

    game.players.push(player);
    
    // Auto-assign seat if available and NOT spectating
    if (!spectate) {
      const seatIndex = game.seats.findIndex(s => s === null);
      if (seatIndex !== -1) {
        game.seats[seatIndex] = player.id;
      }
    }
    
    io.to(roomId).emit('game-state', game);
    syncToFirestore(game);
  });

  socket.on('leave-room', () => {
    const roomId = playerSockets.get(socket.id);
    if (roomId) {
      const game = rooms.get(roomId);
      if (game) {
        // Remove from seats
        const seatIndex = game.seats.indexOf(socket.id);
        if (seatIndex !== -1) game.seats[seatIndex] = null;
        
        // Remove from players
        game.players = game.players.filter(p => p.id !== socket.id);
        
        // Transfer host if needed
        if (game.hostId === socket.id) {
          const nextHost = game.players.find(p => !p.isBot);
          game.hostId = nextHost ? nextHost.id : '';
        }

        // If it was their turn, handle it
        if (game.activePlayerId === socket.id) {
          processAction(game, socket.id, 'fold');
        }

        // Check if any human players are left
        const humanPlayers = game.players.filter(p => !p.isBot && p.status === 'active');
        if (humanPlayers.length === 0) {
          if (turnTimers.has(roomId)) {
            clearTimeout(turnTimers.get(roomId)!);
            turnTimers.delete(roomId);
          }
          rooms.set(roomId, getInitialGameState(roomId));
          const resetGame = rooms.get(roomId)!;
          io.to(roomId).emit('game-state', resetGame);
          syncToFirestore(resetGame);
        } else {
          io.to(roomId).emit('game-state', game);
          syncToFirestore(game);
        }
      }
      socket.leave(roomId);
      playerSockets.delete(socket.id);
    }
  });

  socket.on('toggle-spectate', () => {
    const roomId = playerSockets.get(socket.id);
    if (!roomId) return;
    const game = rooms.get(roomId);
    if (!game) return;

    const seatIndex = game.seats.indexOf(socket.id);
    if (seatIndex !== -1) {
      // Was playing, move to spectate
      game.seats[seatIndex] = null;
      if (game.activePlayerId === socket.id) {
        processAction(game, socket.id, 'fold');
      }
    } else {
      // Was spectating, try to take a seat
      const emptySeat = game.seats.findIndex(s => s === null);
      if (emptySeat !== -1) {
        game.seats[emptySeat] = socket.id;
      }
    }
    io.to(roomId).emit('game-state', game);
    syncToFirestore(game);
  });

  socket.on('toggle-show-hand', () => {
    const roomId = playerSockets.get(socket.id);
    if (!roomId) return;
    const game = rooms.get(roomId);
    if (!game) return;
    const player = game.players.find(p => p.id === socket.id);
    if (player) {
      player.showHandPreference = !player.showHandPreference;
      io.to(roomId).emit('game-state', game);
      syncToFirestore(game);
    }
  });

  socket.on('start-game', () => {
    const roomId = playerSockets.get(socket.id);
    if (!roomId) return;
    const game = rooms.get(roomId);
    if (!game || game.players.length < 2) return;

    startNewHand(game);
    io.to(roomId).emit('game-state', game);
    syncToFirestore(game);
    handleBotTurn(game);
  });

  socket.on('add-bot', ({ seatIndex }) => {
    const roomId = playerSockets.get(socket.id);
    if (!roomId) return;
    const game = rooms.get(roomId);
    if (!game || game.hostId !== socket.id || game.seats[seatIndex] !== null) return;

    const botNames = ['Bot Alpha', 'Bot Beta', 'Bot Gamma', 'Bot Delta', 'Bot Epsilon'];
    const botName = botNames[Math.floor(Math.random() * botNames.length)] + ' ' + (game.players.filter(p => p.isBot).length + 1);

    const botId = `bot-${Math.random().toString(36).substr(2, 9)}`;
    const bot: Player = {
      id: botId,
      name: botName,
      chips: 1000,
      bet: 0,
      cards: [],
      isFolded: false,
      isAllIn: false,
      isDealer: false,
      isSmallBlind: false,
      isBigBlind: false,
      isBot: true,
      status: game.phase === 'waiting' ? 'active' : 'waiting',
      showHandPreference: Math.random() > 0.5,
      totalHands: 0,
      wins: 0,
      aggressionScore: 0.2 + Math.random() * 0.3,
    };

    game.players.push(bot);
    game.seats[seatIndex] = botId;
    io.to(roomId).emit('game-state', game);
    syncToFirestore(game);
  });

  socket.on('remove-bot', ({ botId }) => {
    const roomId = playerSockets.get(socket.id);
    if (!roomId) return;
    const game = rooms.get(roomId);
    if (!game || game.hostId !== socket.id) return;

    const bot = game.players.find(p => p.id === botId && p.isBot);
    if (!bot) return;

    // Remove from seats
    const seatIndex = game.seats.indexOf(botId);
    if (seatIndex !== -1) game.seats[seatIndex] = null;

    // Remove from players
    game.players = game.players.filter(p => p.id !== botId);

    // If it was their turn, handle it
    if (game.activePlayerId === botId) {
      processAction(game, botId, 'fold');
    }

    io.to(roomId).emit('game-state', game);
    syncToFirestore(game);
  });

  socket.on('emoji', (emoji) => {
    const roomId = playerSockets.get(socket.id);
    if (!roomId) return;
    const game = rooms.get(roomId);
    if (!game) return;

    const player = game.players.find(p => p.id === socket.id);
    if (player) {
      player.emoji = emoji;
      io.to(roomId).emit('game-state', game);
      syncToFirestore(game);
      
      // Clear emoji after 3 seconds
      setTimeout(() => {
        const p = game.players.find(p => p.id === socket.id);
        if (p && p.emoji === emoji) {
          p.emoji = undefined;
          io.to(roomId).emit('game-state', game);
          syncToFirestore(game);
        }
      }, 3000);
    }
  });

  socket.on('chat', (message) => {
    const roomId = playerSockets.get(socket.id);
    if (!roomId) return;
    const game = rooms.get(roomId);
    if (!game) return;

    const player = game.players.find(p => p.id === socket.id);
    if (player) {
      player.chatMessage = message;
      io.to(roomId).emit('game-state', game);
      syncToFirestore(game);
      
      // Clear message after 5 seconds
      setTimeout(() => {
        const p = game.players.find(p => p.id === socket.id);
        if (p && p.chatMessage === message) {
          p.chatMessage = undefined;
          io.to(roomId).emit('game-state', game);
          syncToFirestore(game);
        }
      }, 5000);
    }
  });

  socket.on('action', ({ type, amount }) => {
    const roomId = playerSockets.get(socket.id);
    if (!roomId) return;
    const game = rooms.get(roomId);
    if (!game || game.activePlayerId !== socket.id) return;

    processAction(game, socket.id, type, amount);
    io.to(roomId).emit('game-state', game);
    syncToFirestore(game);
  });

  socket.on('disconnect', () => {
    const roomId = playerSockets.get(socket.id);
    if (roomId) {
      const game = rooms.get(roomId);
      if (game) {
        const playerIndex = game.players.findIndex(p => p.id === socket.id);
        if (playerIndex !== -1) {
          const player = game.players[playerIndex];
          player.status = 'disconnected';
          
          // If it was their turn, auto-fold
          if (game.activePlayerId === socket.id) {
            processAction(game, socket.id, 'fold');
            syncToFirestore(game);
          }

          // Check if any human players are left
          const humanPlayers = game.players.filter(p => !p.isBot && p.status === 'active');
          if (humanPlayers.length === 0) {
            // Reset room if no human players left
            if (turnTimers.has(roomId)) {
              clearTimeout(turnTimers.get(roomId)!);
              turnTimers.delete(roomId);
            }
            rooms.set(roomId, getInitialGameState(roomId));
            const resetGame = rooms.get(roomId)!;
            io.to(roomId).emit('game-state', resetGame);
            syncToFirestore(resetGame);
          } else {
            io.to(roomId).emit('game-state', game);
            syncToFirestore(game);
          }
        }
      }
    }
    playerSockets.delete(socket.id);
  });
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
