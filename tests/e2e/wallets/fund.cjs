// node fund.cjs <to> <tDVPN> <SOL>  (devnet test funds, from the project's devnet key file)
const path=require('path'),P=process.env.SNM_PROJECT;
const req=require('module').createRequire(P+'package.json');const w=req('@solana/web3.js'),s=req('@solana/spl-token'),fs=require('fs');
const [to,d,sol]=process.argv.slice(2);const kp=w.Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(process.env.SNM_FUND_KEY))));
const M=new w.PublicKey('Hen2LVP6KooGaXEvdSyCHWghsEY4gLLn7wix8z6zHFSa'),T=s.TOKEN_2022_PROGRAM_ID,D=new w.PublicKey(to),c=new w.Connection('https://api.devnet.solana.com','confirmed');
const a=s.getAssociatedTokenAddressSync(M,kp.publicKey,false,T),b=s.getAssociatedTokenAddressSync(M,D,false,T);
const tx=new w.Transaction();if(+d)tx.add(s.createAssociatedTokenAccountIdempotentInstruction(kp.publicKey,b,D,M,T),s.createTransferCheckedInstruction(a,M,b,kp.publicKey,BigInt(Math.round(d*1e6)),6,[],T));if(+sol)tx.add(w.SystemProgram.transfer({fromPubkey:kp.publicKey,toPubkey:D,lamports:Math.round(sol*1e9)}));
w.sendAndConfirmTransaction(c,tx,[kp]).then(x=>console.log('funded',kp.publicKey.toBase58().slice(0,8),'->',to,d,'tDVPN',sol,'SOL',x)).catch(e=>{console.log('ERR',e.message);process.exit(1)});
