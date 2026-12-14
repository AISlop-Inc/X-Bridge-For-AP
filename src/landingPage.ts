import { optOutCode } from './twitter.ts';

export function landingPage(host: string) {
    return `<!doctype html>
<html lang="ja">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>X-Bridge-For-AP｜フォローと配信停止の方法</title>
<style>
body{font:1rem/1.8 system-ui,sans-serif;max-width:42rem;margin:8vh auto;padding:0 1.25rem;color:#202c37}
h1{font-size:1.6rem;line-height:1.45}h2{font-size:1.15rem;margin-top:2rem}
code{display:block;background:#eff6f5;color:#07594e;padding:1rem;font-size:1.05rem;border-radius:.5rem;user-select:all;overflow-wrap:anywhere}
a{color:#07594e}section{border-top:1px solid #d5dfdf;margin-top:2rem}
</style>
<main>
<h1>X-Bridge-For-AP</h1>
<p lang="en">for Educational purposes only</p>
<p>Xの公開投稿を、ActivityPubに対応したサービスのホームタイムラインで読めます。</p>
<nav><a href="#follow">フォローする</a>　<a href="#opt-out">自分の投稿の配信を止める</a></nav>
<section id="follow">
<h2>フォローする方法</h2>
<p>お使いのサービスで「@Xのユーザー名@${host}」を検索し、プロフィールからフォローしてください。</p>
</section>
<section id="opt-out">
<h2>自分の投稿の配信を止める方法（オプトアウト）</h2>
<p>対象のXアカウントから次の文字列だけを通常の公開投稿として投稿してください。</p>
<code>${optOutCode}</code>
<p>大文字と小文字を変えず、説明文やハッシュタグは付けないでください。<br>
返信、引用、リポストでは停止できません。</p>
<h2>いつ停止されますか？</h2>
<p>フォロワーがいるアカウントは、最近の投稿状況に応じて約5分〜6時間ごとに確認します。<br>
停止用の投稿を検出すると配信を停止します。<br>
初めてアカウントを検索されたときにも確認します。<br>
Xの公開ページに投稿が表示されない場合や取得に失敗した場合は、検出できないことがあります。</p>
<h2>停止後はどうなりますか？</h2>
<p>このブリッジに保存した投稿を削除し、新しいフォローを受け付けなくなります。<br>
連合先に削除を通知しますが、すでに配信した投稿が相手のサーバーに残る場合があります。<br>
停止後にXの投稿を消しても、配信は自動で再開されません。</p>
</section></main></html>`;
}
