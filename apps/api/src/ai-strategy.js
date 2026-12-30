const ROLE_TARGETS = { batter: 8, bowler: 6, 'all-rounder': 4, wicketkeeper: 2 };
const normalizeRole = (role='') => {
  const value=String(role).toLowerCase();
  if(value.includes('keeper')) return 'wicketkeeper';
  if(value.includes('all')) return 'all-rounder';
  if(value.includes('bowl')) return 'bowler';
  return 'batter';
};

export function chooseAiBid({ team, player, currentBid, bidIncrement, leadingTeam }) {
  if(!team?.isAI || !player || team.name===leadingTeam || team.roster.length>=25) return null;
  const role=normalizeRole(player.role);
  const have=team.roster.filter(p=>normalizeRole(p.role)===role).length;
  const need=Math.max(0,(ROLE_TARGETS[role]??4)-have);
  const aggression=Math.min(1,Math.max(0,Number(team.strategy?.aggression??0.55)));
  const multiplier=(1.15+aggression*2.25)*(1+Math.min(0.3,need*0.05));
  const cap=Math.floor(Number(player.basePrice)*multiplier);
  const amount=Number(currentBid)+(leadingTeam?Number(bidIncrement):0);
  if(!Number.isSafeInteger(amount)||amount>cap||amount>team.purse) return null;
  return { amount, cap, roleNeed:need };
}
