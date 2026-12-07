# Critères de revue du pilote combiné

Ces critères sont fixés avant les sessions modèles. Ce pilote est exploratoire : trois tâches, une exécution par méthode et par tâche ne démontrent pas une économie générale.

- Même contrat métier et même snapshot de départ pour chaque paire. Tous les bugs existent avant l'exécution ; les résultats attendus ne sont pas réécrits après observation.
- Le bras habituel peut explorer avec rg, sélectionner ses tests et regrouper ses commandes. Aucune obligation de charger tous les fichiers ou tous les logs.
- Le classement des fichiers du bras assisté utilise seulement la demande publique et les fichiers disponibles aux deux bras. Pas de liste de fichiers fautifs, de patch de référence ou d'oracle fournis à l'indexeur.
- Les coûts de préparation par modèle, s'il y en a, sont inclus. Le contexte produit localement sans modèle entre dans les compteurs du tour quand il est lu. Temps/index local et taille retournée sont enregistrés séparément.
- Node fixé par chemin absolu ; validation préalable de chaque fixture et des commandes exactement présentées aux agents. Helpers et fixtures hachés.
- Oracle externe et suite complète finale obligatoires pour compter un succès. Vérifier les tests/contrat intacts. Conserver patchs finaux et fichiers nécessaires pour reproduire les contrôles hors des répertoires temporaires.
- Enregistrer aussi les échecs, lectures supplémentaires, tests ciblés puis complets, contexte inutilisé, latence, cache et tokens de sortie. Un résultat sans compteur n'est pas zéro token.
- Comparer d'abord les succès et ensuite les consommations, par paire. Ne pas publier un gain de tokens obtenu par abandon ou validation incomplète.
- Une session maximum par bras et tâche dans ce lot, six au total. Aucun retry opportuniste ; toute nouvelle expérience nécessite un protocole distinct. Arrêt si quota/auth indisponible.
- Les économies observées décrivent ces tâches et ce modèle. Pas de conversion en durée de forfait ni en coût facturé sans données correspondantes ; pas de causalité attribuée à un composant du combo sans ablation.
