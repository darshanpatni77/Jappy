import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseAiBid } from '../src/ai-strategy.js';

test('AI bids within a role-aware budget and increments an existing bid', () => {
  const team={name:'AI',isAI:true,purse:1000,roster:[],strategy:{aggression:0.7}};
  const player={name:'Top Batter',role:'Batter',basePrice:100};
  assert.deepEqual(chooseAiBid({team,player,currentBid:100,bidIncrement:10,leadingTeam:null}),{amount:100,cap:354,roleNeed:8});
  assert.deepEqual(chooseAiBid({team,player,currentBid:100,bidIncrement:10,leadingTeam:'Human'}),{amount:110,cap:354,roleNeed:8});
});

test('AI does not bid when leading, over budget, or not an AI team', () => {
  const team={name:'AI',isAI:true,purse:105,roster:[],strategy:{aggression:0.2}};
  const player={name:'Player',role:'Bowler',basePrice:100};
  assert.equal(chooseAiBid({team,player,currentBid:100,bidIncrement:10,leadingTeam:'AI'}),null);
  assert.equal(chooseAiBid({team,player,currentBid:100,bidIncrement:10,leadingTeam:'Human'}),null);
  assert.equal(chooseAiBid({team:{...team,isAI:false},player,currentBid:100,bidIncrement:10,leadingTeam:null}),null);
});
