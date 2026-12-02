
import { supabase } from './supabase.js';

const { data, error } = await supabase
  .from('participants')
  .select('id')
  .limit(1);

if (error) {
  console.error('Connection failed:', error.message);
  process.exit(1);
}

console.log('ATHAR connected to Supabase successfully!');