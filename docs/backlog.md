# Backlog

## Da fare

- **Esportare domande in altri quiz propri.** Da una lista, selezionare una o più domande di un proprio quiz e copiarle in un altro quiz dello stesso utente (con le impostazioni, le immagini e le risposte).
- **Proposta 3 dell'editor, pannello "Impostazioni" richiudibile:** rimandata a decisione futura (vedi artifact "Editor più leggero").
- **Recupero password via email:** serve un servizio SMTP (es. Resend) e le impostazioni Supabase (vedi messaggi precedenti).
- **Stili del sito (temi):** cambiare quelli esistenti (Default, Frutiger Metro, Liquid Metal, VHS 80s) e/o aggiungerne di nuovi.

## Problemi noti (review del 2026-11-30, non pianificati)

Il progetto è considerato completo: le prossime modifiche saranno soprattutto grafiche. Questi
punti restano aperti; i test di `tests/attacks-db.test.ts` ne documentano una parte.

- **Quiz ospite mai cancellati:** la pulizia alla chiusura della scheda (`app/dashboard/page.tsx`) non cancella nulla, e il tetto globale di 5000 quiz ospite può bloccare la modalità ospite per tutti. Serve una pulizia lato server.
- **Quiz ospite leggibili da chiunque:** domande e risposte dei quiz ospite si leggono dalla tabella; nelle partite di quiz ospite un giocatore può leggere le risposte.
- **Risposte delle partite finite pubbliche:** il testo scritto dai giocatori resta leggibile da chiunque dopo la partita.
- **Nickname con spazi o caratteri non validi:** la registrazione con password fallisce con un errore tecnico.
- **Nickname nella stanza:** "Ann" e "ann" possono entrare insieme.
- **Link `/profile?code=used`:** rigenera il codice di recupero senza chiedere.
- **Reset password riuscito:** chi accede con l'email torna alla home senza messaggio.
