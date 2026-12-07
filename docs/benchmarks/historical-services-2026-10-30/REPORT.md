# Premier replay historique — NiceHub Services

Date : 30 octobre 2026.

## Verdict

**Signal favorable, pas encore un gain démontré comme reproductible.** Sur la partie backend d'un vrai bug de badges non lus, les deux agents Sol ont corrigé les deux fichiers nécessaires. Chacun passe les 27 tests sélectionnés et les 12 scénarios indépendants. Le mode assisté consomme 98 914 tokens d'entrée + sortie, contre 117 607 pour le mode habituel : **−15,9 % observés sur cette paire**, contexte préparé inclus.

Une session par mode, ordre fixe, cache non contrôlé et parcours différents : on ne peut attribuer causalement l'écart à un composant, ni annoncer −15,9 % en général ou sur un forfait. Il n'y a pas eu de répétition ou de choix du meilleur résultat après coup.

## Un vrai état historique

Projet choisi : `/Users/hmannai/Downloads/nicehub-services`. Correctif `aa94dce0c2b08844945149114ce5e305a3be1722`, parent `56f54f98751c81d434f0072256d7e9541ed32dc4`.

Le défaut réel combinait une initialisation Firebase asynchrone non attendue, une clé d'entrée basée sur le lecteur au lieu du candidat de la conversation et une remise à zéro pouvant créer une entrée vide. La route ne transmettait pas l'identité du candidat au service. Le replay porte uniquement sur ces deux fichiers backend. Flutter et les règles Firestore du même commit sont hors périmètre.

Les agents disposent du backend historique complet en sources JavaScript/JSON : **147 fichiers, 2 051 144 octets**, et des tests historiques. Le test de régression ajouté dans le correctif a été reporté sur la baseline. Les copies ont un unique commit de départ, sans historique du correctif ni remote. Aucun chemin de solution, patch ou oracle ne figure dans les prompts. Les tâches et instructions sont identiques sauf la commande du mode.

Les fichiers d'environnement, clés privées et scripts d'exploitation ne sont pas copiés. Les dépendances installées localement sont utilisées via un lien ; leurs versions sont enregistrées, mais elles ne sont pas garanties identiques à celles du jour du commit. Les projets NiceHub actifs n'ont pas été modifiés. Les commits de préparation concernent uniquement les copies temporaires ; aucun push n'a été effectué.

## Validation avant et après

Suite offline sélectionnée : `serviceRequestInboxUnread`, `serviceRequestNotifications`, `serviceRequestRules`.

- Parent historique : 26 tests réussis, un échec reproduit.
- Correctif historique de référence : 27/27 réussis.
- Correction du bras habituel : 27/27 réussis, 12 contrôles indépendants réussis.
- Correction du bras assisté : 27/27 réussis, 12 contrôles indépendants réussis.

Les contrôles indépendants exercent les corps AST réels du service et du handler, avec doubles de Firebase, DB et accès. Ils vérifient les deux lecteurs, la clé de conversation, l'absence de création d'entrée, les paramètres absents, Firebase indisponible, une entrée manquante, le passage des arguments depuis la route, le lecteur anonyme, le refus d'un administrateur non participant et un through_id invalide. Ils ne constituent pas une requête HTTP bout en bout. L'oracle peut rejeter des refactorings qui changeraient la forme d'extraction ; il reste fixé pendant le pilote.

La suite complète de l'application, le build frontend/mobile et la production n'ont pas été testés. Les tests, configurations, helpers et instructions sont restés intacts. Les deux patchs sont équivalents au correctif backend historique ; le bras habituel ajoute une garde optionnelle sur la présence de `firestore`. Le superviseur a relancé l'oracle après les sessions : succès des deux côtés.

## Mesures fournisseur et outils

Modèle demandé : `gpt-6.1-sol`, effort low. Runtime vérifié : Node24.22.1. Ordre fixé : habituel puis assisté. Deux sessions, aucun retry. Durées ci-dessous mesurent les sessions CLI, pas la préparation du banc.

| Mesure | Habituel | Assisté |
|---|---:|---:|
| Tokens d'entrée | 116 588 | 97 919 |
| Dont entrée en cache | 91 648 | 76 544 |
| Entrée hors cache | 24 940 | 21 375 |
| Tokens de sortie | 1 019 | 995 |
| Dont raisonnement | 8 | 8 |
| Entrée + sortie | **117 607** | **98 914** |
| Commandes shell terminées | 6 | 5 |
| Vérifications via helper | 2 | 2 |
| Lectures get-log | 0 | 0 |
| Réponses helper, contexte inclus | 15 773 octets | 9 746 octets |
| Durée session | 27,900 s | 25,809 s |
| Validation indépendante | Réussie | Réussie |

L'entrée en cache est incluse dans l'entrée totale ; le raisonnement est inclus dans la sortie. On n'ajoute pas ces colonnes une seconde fois. Les compteurs du tour incluent les lectures de fichiers, prompts, réponses du helper et autres interactions internes du modèle. Les octets helper seuls ne couvrent pas tout le contexte.

Les deux sessions expérimentales totalisent **214 507 tokens d'entrée**, dont **168 192 en cache**, et **2 014 tokens de sortie**, soit 216 521 entrée + sortie. Ces compteurs excluent les échanges de préparation/review avec le superviseur, les pilotes précédents et le travail de Sol hors de ces deux sessions. Aucune conversion en prix ou durée de forfait.

## Ce que l'assistance a réellement fait

Le premier check assisté inclut automatiquement un contexte lexical depuis TASK.md : 200 fichiers source/tests scannés, 2 366 579 octets analysés localement, environ 268 ms de préparation sans modèle supplémentaire. Cinq extraits bornés à 7000 caractères au total, avec noms et scores, sont transmis dans la réponse. Leur coût est inclus dans l'usage du tour.

Le ranking n'a reçu ni patch, ni oracle, ni liste des fichiers fautifs. Il a aussi proposé des fichiers peu pertinents (interventions et artisans), et n'a pas inclus le service concerné dans les cinq extraits. Le test de régression et la route figuraient dans la sélection. Les agents ont donc dû lire eux-mêmes le service et suivre les références. Le ranking n'a pas été ajusté après cette observation.

La première réponse assistée est **plus grosse** que la réponse brute : 9483 contre 8472 octets. La confirmation finale est en revanche plus petite : 263 contre 7301 octets. L'agent assisté a regroupé la lecture de TASK/AGENTS avec une recherche de code et a terminé avec une commande shell de moins. Le mode normal avait une commande séparée de lecture des instructions. Impossible d'isoler le rôle du contexte, du résumé final, du regroupement d'appels ou de la variabilité du modèle.

Les deux agents exécutent les trois suites à chaque check : les tests ciblés sont disponibles mais non utilisés. Aucun get-log n'a été demandé. Ce pilote exerce donc contexte automatique + résumé, pas tous les facteurs envisagés. Le renderer est un adaptateur shell expérimental ; l'enveloppe et le workflow MCP produit ne sont pas évalués.

## Décision proposée

Conserver ce protocole comme premier cas réel et **ne pas ajouter de promesse d'économie au produit**. La validation suivante devrait répéter cette paire avec ordre inversé et inclure un autre bug historique. Garder aussi les résultats défavorables et mesurer séparément un bras « résumé seul » avant d'attribuer le bénéfice au sélecteur de contexte. Pas de nouvelle session engagée dans ce lot.

## Preuves et reproduction locale

- `source-metadata.json`, `preparation.json`, `manifest.json` : provenance, copies et hashes.
- `baseline-sanitized.tar.gz` : sources/tests de départ, sans .git, dépendances ou environnement.
- `historical-backend.patch` et `historical-regression.test.js` : référence conservée hors des copies agents.
- `runs/{normal,assisted}/` : prompts, traces CLI, logs/rendus, patchs, fichiers finaux et validations indépendantes.
- `dependency-versions.json`, `sieve-snapshot.mjs`, `runner.mjs`, `oracle.mjs`, `pilot.py` : outils et versions.
- `baseline-*.txt`, `corrected-*.txt`, `preflight-*.txt` : échecs avant correction et validation de la référence.

Les scripts `pilot.py` refusent d'écraser un lot déjà préparé/exécuté. Revoir les traces et relancer l'oracle ne nécessite pas de nouvel appel modèle. Les chemins locaux des dépendances et du runtime doivent être adaptés pour reproduire le banc sur une autre machine.
